/** 在线源子模块：ui.js — 顶栏 / 探索页 / 筛选条 / 收藏 / 历史 / 新手空态。 */
window.MHONLINE_UI = function (O) {
  'use strict';
  var OU = window.ONLINE_UTILS;
  var isMapLike = OU.isMapLike, pairs = OU.pairs, leafTitle = OU.leafTitle;
  var isLeaf = OU.isLeaf, flatChapters = OU.flatChapters, esc0 = OU.esc0;

  var FAV = window.ONLINE_FAV({
    S: O.S, api: api, post: post, renderHome: renderHome,
    loadInst: function (k) { return O.loadInst(k); },
    coverSpec: O.coverSpec, flatChapters: flatChapters, toast: toast
  });
  var favAll = FAV.all, favPull = FAV.pull, favSave = FAV.save;
  var favKey = FAV.key, favHas = FAV.has, favCount = FAV.count;
  var favList = FAV.list, favSaveCover = FAV.saveCover, favInst = FAV.inst;
  var favRefreshCover = FAV.refreshCover, favFixAll = FAV.fixAll;
  var favToggle = FAV.toggle, checkFavs = FAV.check;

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

  /* 顶栏只建一次（#onHead 常驻）：
     左侧 [库][源][ 搜索框（弹性，靠左） ] | 共 N 本，右侧 [浏览|收藏|历史] + [分类][刷新][设置]。
     搜索框夹在源按钮与计数之间，计数自带的左边框就是它右边的分隔线；分段控件与 .seg-thumb
     不随 renderHome 重建，滑块才能在模式间平滑滑动。 */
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
      /* 同步切换页签与滑块（点击即刻跟手），历史数据到了再原地重绘一次。 */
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

  function tabsHtml() {
    if (O.S.favOpen || O.S.histOpen) return '';
    var ex = (O.S.inst && O.S.inst.explore) || [];
    if (ex.length < 2) return '';
    var active = (O.S.catOpen || (O.S.view && (O.S.view.mode === 'search' || O.S.view.mode === 'cat')))
      ? -1 : O.S.tab;
    return '<div class="ontabs">' + ex.map(function (e, i) {
      return '<button type="button" class="afwchip ontab' + (active === i ? ' on' : '') + '"'
        + ' data-t="' + i + '">' + esc0(e.title || ('页 ' + (i + 1))) + '</button>';
    }).join('') + '</div>';
  }

  function optionsBarHtml() {
    var v = O.S.view;
    if (!v || (v.mode !== 'search' && v.mode !== 'cat')) return '';
    var owner = v.mode === 'search' ? (O.S.inst && O.S.inst.search) : (O.S.inst && O.S.inst.categoryComics);
    var list = (owner && owner.optionList) || [];
    if (!list.length) return '';
    var curOpts = Array.isArray(v.opts) ? v.opts : optionsFrom(list);
    return '<div class="onopts">' + list.map(function (o, idx) {
      var opts = o && o.options;
      if (!Array.isArray(opts) || !opts.length) return '';
      var label = (o && (o.label || o.title)) || '';
      return '<label class="onopt">' + (label ? '<span>' + esc0(label) + '</span>' : '')
        + '<select data-opti="' + idx + '">' + opts.map(function (it) {
          var val, txt;
          if (it && typeof it === 'object') { val = it.value; txt = it.title || it.value; }
          else {
            var sp = String(it || '').split('-');
            val = sp[0]; txt = sp.slice(1).join('-') || sp[0];
          }
          return '<option value="' + esc0(val) + '"'
            + (String(val) === String(curOpts[idx]) ? ' selected' : '') + '>' + esc0(txt) + '</option>';
        }).join('') + '</select></label>';
    }).join('') + '</div>';
  }

  function cardHtml(c) {
    var cover = c.__cover || '';
    var sub = c.subtitle || '';
    var fav = favHas(c.id);
    return '<div class="thumbcell oncell" data-c="' + esc0(c.id) + '"'
      + ' data-notip="1" title="' + esc0(c.title || '') + '">'
      + (cover ? '<img class="skel" src="' + cover + '" loading="lazy" decoding="async" alt="">'
        : '<img class="skel" data-cover="' + esc0(c.id) + '" loading="lazy" decoding="async" alt="">')
      + '<div class="tcname">' + esc0(c.title || '（没有书名）') + '</div>'
      + '<div class="tcmeta"><span>' + esc0(sub) + '</span></div>'
      + '<div class="tchover">'
      + '<div class="onhacts">'
      + '<button type="button" class="ghost small" data-read="' + esc0(c.id) + '">阅读</button>'
      + '<button type="button" class="ghost small onfav' + (fav ? ' on' : '') + '"'
      + ' data-fav="' + esc0(c.id) + '" title="' + (fav ? '取消收藏' : '收藏') + '">'
      + (fav ? '★' : '☆') + '</button>'
      + '</div>'
      + '<div class="tclink">' + esc0(sub || '查看详情与章节') + '</div>'
      + '</div></div>';
  }

  /* 收藏卡片副标题：全源视图显示「源名 · 副标」，当前源视图不重复源名（f.sub 与源名相同时只留一个）。 */
  function favMetaText(f, src, showAll) {
    var srcName = src ? src.name : f.s;
    var parts = [];
    if (showAll && srcName) parts.push(srcName);
    if (f.sub && f.sub !== srcName) parts.push(f.sub);
    if (!parts.length) parts.push(srcName || '');
    return parts.join(' · ');
  }

  function favListHtml(list, showAll) {
    if (!list.length) {
      return '<div class="on-empty compact"><b>' + (showAll ? '还没有任何收藏' : '这个源还没有收藏') + '</b>'
        + '<p>在漫画卡片或详情页点 ☆ 收藏，记录保存在本机。</p></div>';
    }
    var sel = O.S.favSel || {};
    return '<div class="thumbgrid ongrid">' + list.map(function (f) {
      var src = curSourceOf(f.s);
      var k = favKey(f.s, f.id);
      var on = !!sel[k];
      return '<div class="thumbcell oncell onfavcell' + (on ? ' sel' : '') + '" data-fs="' + esc0(f.s) + '"'
        + ' data-fc="' + esc0(f.id) + '" data-fk="' + esc0(k) + '" data-notip="1" title="' + esc0(f.title || '') + '">'
        + '<label class="check chk cellchk" title="选中这一本">'
        + '<input type="checkbox" data-fsel="1"' + (on ? ' checked' : '') + '><span></span></label>'
        + '<img class="skel" src="' + esc0(f.cover || '') + '" loading="lazy" decoding="async" alt=""'
        + ' data-fkey="' + esc0(k) + '"'
        + ' data-fsrc="' + esc0(f.s) + '" data-fid="' + esc0(f.id) + '">'
        + '<div class="tcname">' + esc0(f.title || '（没有书名）')
        + (f.up ? '<b class="onup" title="比上次多 ' + f.up + ' 话">+' + f.up + '</b>' : '')
        + '</div>'
        + '<div class="tcmeta"><span>' + esc0(favMetaText(f, src, showAll)) + '</span></div>'
        + '<div class="tchover"><div class="onhacts">'
        + '<button type="button" class="ghost small" data-fopen="1">打开</button>'
        + '<button type="button" class="ghost small onfav on" data-fdel="1" title="取消收藏">★</button>'
        + '</div><div class="tclink">' + esc0(src ? src.name : f.s) + '</div></div>'
        + '</div>';
    }).join('') + '</div>';
  }

  function favHtml() {
    var showAll = !!O.S.favAllSources;
    var list = favList(showAll);
    return '<div class="onfavwrap"><div id="onFavList">' + favListHtml(list, showAll) + '</div></div>';
  }

  /* ---- 收藏多选：复用本地库卡片勾选框 + 底部批量条套路 ---- */
  var favSelAnchor = '';

  function visibleFavKeys() {
    var b = O.bodyEl();
    if (!b) return [];
    return Array.prototype.map.call(b.querySelectorAll('.onfavcell'), function (el) {
      return el.getAttribute('data-fk');
    });
  }

  function bindFavDock() {
    var dock = document.getElementById('onBatchActs');
    if (!dock || dock.__wired) return;
    dock.__wired = 1;
    var allBtn = document.getElementById('onSelAll');
    if (allBtn) allBtn.onclick = function () {
      var keys = visibleFavKeys();
      if (!keys.length) return;
      var sel = O.S.favSel || (O.S.favSel = {});
      var allOn = keys.every(function (k) { return !!sel[k]; });
      keys.forEach(function (k) { if (allOn) delete sel[k]; else sel[k] = 1; });
      favSelAnchor = '';
      syncFavSelUI();
    };
    var delBtn = document.getElementById('onFavRemoveSel');
    if (delBtn) delBtn.onclick = function () {
      var sel = O.S.favSel || {};
      var keys = Object.keys(sel).filter(function (k) { return sel[k]; });
      if (!keys.length) return;
      appConfirm('取消收藏选中的 ' + keys.length + ' 本漫画？', { title: '取消收藏', okText: '取消收藏', danger: true }).then(function (ok) {
        if (!ok) return;
        var all = favAll();
        keys.forEach(function (k) { delete all[k]; });
        favSave();
        O.S.favSel = {};
        favSelAnchor = '';
        renderHome();
        toast('已取消收藏 ' + keys.length + ' 本', 2400);
      });
    };
    var clrBtn = document.getElementById('onFavClearSel');
    if (clrBtn) clrBtn.onclick = function () {
      O.S.favSel = {};
      favSelAnchor = '';
      syncFavSelUI();
    };
  }

  function clearFavSel() {
    O.S.favSel = {};
    favSelAnchor = '';
    var dock = document.getElementById('onBatchActs');
    if (dock) dock.hidden = true;
  }

  function syncFavSelUI() {
    var b = O.bodyEl();
    if (!b) return;
    var sel = O.S.favSel || {};
    var n = 0;
    b.querySelectorAll('.onfavcell').forEach(function (el) {
      var k = el.getAttribute('data-fk');
      var on = !!sel[k];
      el.classList.toggle('sel', on);
      var cb = el.querySelector('input[data-fsel]');
      if (cb && cb.checked !== on) cb.checked = on;
      if (on) n++;
    });
    var dock = document.getElementById('onBatchActs');
    if (dock) {
      dock.hidden = !(O.S.favOpen && n > 0);
      var cnt = document.getElementById('onSelCount');
      if (cnt) cnt.textContent = String(n);
    }
    if (typeof window.syncDrawerLock === 'function') { try { window.syncDrawerLock(); } catch (e) {} }
  }

  function histHtml() {
    var list = O.histList(null);
    if (!list.length) {
      return '<div class="on-empty compact"><b>还没有阅读记录</b>'
        + '<p>打开任意在线漫画章节开始阅读，会自动记住看到第几话第几页。</p></div>';
    }
    var bar = '<div class="onhistbar"><button type="button" class="ghost small" id="onHistClear">清空历史</button></div>';
    return '<div class="onhistwrap">' + bar + '<div class="onhist-list">' + list.map(function (h) {
      var src = curSourceOf(h.s);
      var meta = [src ? src.name : h.s];
      if (h.epTitle) meta.push(h.epTitle);
      if (h.total > 0) meta.push('第 ' + ((Number(h.page) || 0) + 1) + '/' + h.total + ' 页');
      return '<div class="onhist-row" data-hs="' + esc0(h.s) + '" data-hc="' + esc0(h.id) + '" data-hep="' + esc0(h.ep || '') + '">'
        + '<div class="onhist-cov">' + (h.cover ? '<img src="' + esc0(h.cover) + '" loading="lazy" alt="">' : '') + '</div>'
        + '<div class="onhist-info"><b>' + esc0(h.title || '（没有书名）') + '</b>'
        + '<span>' + esc0(meta.filter(Boolean).join(' · ')) + '</span></div>'
        + '<button class="ghost small" type="button" data-hopen="1">继续</button>'
        + '<button class="ghost iconbtn onhist-del" type="button" data-hdel="1" title="移除记录" aria-label="移除">'
        + iconSvg('close') + '</button>'
        + '</div>';
    }).join('') + '</div></div>';
  }

  document.addEventListener('load', function (ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG' || !img.classList) return;
    if (img.classList.contains('skel') && img.closest && img.closest('#onlinePane, .ondetail-dlg')) {
      img.classList.remove('skel');
    }
  }, true);

  document.addEventListener('error', function (ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG' || !img.getAttribute) return;
    if (img.classList && img.classList.contains('skel') && img.closest && img.closest('#onlinePane, .ondetail-dlg')) {
      img.classList.remove('skel');
    }
    var key = img.getAttribute('data-fkey');
    if (!key || img.getAttribute('data-fix') === '1') return;
    img.setAttribute('data-fix', '1');
    favRefreshCover(img.getAttribute('data-fsrc') || '', img.getAttribute('data-fid'), key);
  }, true);

  function gridHtml(list) {
    if (!list.length) return '<p class="on-tip">这里没有内容。</p>';
    return '<div class="thumbgrid ongrid">' + list.map(cardHtml).join('') + '</div>';
  }

  function sectionsHtml(secs) {
    return secs.map(function (sec, si) {
      var expanded = O.S.expand[si];
      var rows = expanded ? sec.comics : sec.comics.slice(0, 12);
      var more = sec.comics.length > 12 && !expanded;
      return '<section class="onsec">'
        + '<div class="shelfcap"><b>' + esc0(sec.title || '推荐') + '</b>'
        + '<em>' + sec.comics.length + ' 本</em><i></i>'
        + (more ? '<button type="button" class="ghost small onmore" data-s="' + si + '">'
          + '展开全部</button>' : '')
        + '</div>' + gridHtml(rows) + '</section>';
    }).join('');
  }

  function pagerHtml(v) {
    if (v.cursor) {
      if (!v.next) return '';
      return '<div class="onpager"><span>第 ' + v.page + ' 页</span>'
        + '<button class="ghost small" type="button" id="onNext">下一页</button></div>';
    }
    if (!v.maxPage || v.maxPage <= 1) return '';
    return '<div class="onpager">'
      + '<button class="ghost small" type="button" id="onPrev"' + (v.page > 1 ? '' : ' disabled') + '>上一页</button>'
      + '<span>第 ' + v.page + ' / ' + v.maxPage + ' 页</span>'
      + '<button class="ghost small" type="button" id="onNext"'
      + (v.page < v.maxPage ? '' : ' disabled') + '>下一页</button>'
      + '</div>';
  }

  function mainHtml() {
    if (O.S.favOpen) return favHtml();
    if (O.S.histOpen) return histHtml();
    if (O.S.loading) return '<div class="on-load">' + dotsHtml() + '<em>正在加载内容…</em></div>';
    if (!O.S.inst) return '<p class="on-tip">点击左上角选源，或在源库中启用内置源。</p>';
    if (O.S.catOpen) {
      var groups = categoryGroups();
      if (!groups.length) return '<p class="on-tip">这个源没有可列出的分类。</p>';
      var byGroup = {};
      groups.forEach(function (g) { (byGroup[g.group] = byGroup[g.group] || []).push(g); });
      return '<div class="oncatbox">' + Object.keys(byGroup).map(function (name) {
        return '<div class="oncatpart">'
          + (name ? '<div class="shelfcap"><b>' + esc0(name) + '</b><i></i></div>' : '')
          + '<div class="onchips">' + byGroup[name].map(function (g) {
            return '<button type="button" class="afwchip" data-cat="' + esc0(g.category)
              + '" data-p="' + esc0(g.param) + '">' + esc0(g.label) + '</button>';
          }).join('') + '</div></div>';
      }).join('') + '</div>';
    }
    var v = O.S.view;
    if (!v || v.kind === 'none') return '<p class="on-tip">这个源没有探索页，直接用上方搜索框查找漫画。</p>';
    if (v.kind === 'grid') {
      return (v.title ? '<div class="shelfcap"><b>' + esc0(v.title) + '</b><i></i></div>' : '')
        + optionsBarHtml() + gridHtml(v.comics) + pagerHtml(v);
    }
    return sectionsHtml(v.sections || []);
  }

  function emptyStateHtml() {
    return '<div class="on-empty">'
      + '<div class="on-empty-head">'
      + '<span class="on-empty-ico" aria-hidden="true">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"'
      + ' stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>'
      + '</svg></span>'
      + '<div><b>还没有启用在线源</b>'
      + '<p>从内置源库挑选常用漫画站，启用后即可搜索、阅读，并自动记录历史与收藏。</p></div>'
      + '</div>'
      + '<div class="on-empty-acts">'
      + '<button class="primary small" type="button" id="onQuickRec">启用常用源</button>'
      + '<button class="ghost small" type="button" id="onBrowseBuiltin">浏览内置源库</button>'
      + '<button class="ghost small" type="button" id="onAdd">从仓库 / 本地导入</button>'
      + '</div></div>';
  }

  /* 对容器内所有 .seg 同步一次（首帧无过渡落位由 SEG 自己处理）。 */
  function syncSegs(root) {
    if (!root) return;
    if (window.SEG && window.SEG.syncIn) { window.SEG.syncIn(root); return; }
    if (!window.SEG) return;
    root.querySelectorAll('.seg').forEach(function (el) { window.SEG.sync(el); });
  }

  function renderHome(anim) {
    var h = O.headEl ? O.headEl() : null;
    var b = O.bodyEl();
    if (!b) return;
    if (!O.S.sources.length) {
      O.S.favSel = {};
      if (h) { h.innerHTML = O.storeBtnHtml() + '<span class="sp"></span>'; h.__onWired = 0; }
      b.innerHTML = (h ? '' : '<div class="onbar onloadbar">' + O.storeBtnHtml() + '<span class="sp"></span></div>')
        + emptyStateHtml();
      O.wireStoreBtn();
      var dk0 = document.getElementById('onBatchActs');
      if (dk0) dk0.hidden = true;
      var quick = document.getElementById('onQuickRec');
      if (quick) quick.onclick = function () {
        quick.disabled = true; quick.textContent = '正在启用…';
        post('/api/online/install_seed', { keys: O.RECOMMENDED_KEYS }).then(function (r) {
          if (!r || r.ok === false) {
            quick.disabled = false; quick.textContent = '启用常用源';
            toast((r && r.error) || '启用失败', 3600);
            return;
          }
          O.refresh().then(function () {
            toast('已启用 ' + (r.installed || 0) + ' 个源', 2400);
            if (O.S.cur) O.pickSource(O.S.cur);
            else renderHome();
          });
        }).catch(function (e) {
          quick.disabled = false; quick.textContent = '启用常用源';
          toast('启用失败：' + ((e && e.message) || e), 3600);
        });
      };
      var browse = document.getElementById('onBrowseBuiltin');
      if (browse) browse.onclick = function () { O.openSourceHub('store'); };
      var add = document.getElementById('onAdd');
      if (add) add.onclick = function () { O.openSourceHub('import'); };
      return;
    }
    if (!O.S.favOpen && O.S.favSel && Object.keys(O.S.favSel).length) {
      O.S.favSel = {};
      favSelAnchor = '';
    }
    if (h) {
      /* 顶栏常驻：只在结构缺失时建一次，之后只同步文案 / 选中态 / 计数，绝不整块重建。 */
      if (!h.querySelector('#onPickSrc')) { h.innerHTML = toolbarInnerHtml(); h.__onWired = 0; }
      wireToolbar(h);
      syncToolbar(h);
      b.innerHTML = tabsHtml() + '<div class="onmain">' + mainHtml() + '</div>';
    } else {
      b.innerHTML = toolbarHtml() + tabsHtml() + '<div class="onmain">' + mainHtml() + '</div>';
      var bh = b.querySelector('.onbar');
      wireToolbar(bh);
      syncToolbar(bh);
    }
    wireHome();
    paintCovers(b);
    if (h) syncSegs(h);
    syncSegs(b);
    bindFavDock();
    syncFavSelUI();
    /* 收藏 / 历史是本地记录页：浏览页的报错条不跟过来（切回浏览时照常显示）。 */
    var eb = document.getElementById('onErr');
    if (eb) {
      if (O.S.favOpen || O.S.histOpen) eb.hidden = true;
      else if (O.S.err) eb.hidden = false;
    }
    if (anim && window.ANIM && ANIM.paneIn) {
      var m = b.querySelector('.onmain');
      if (m) ANIM.paneIn(m, anim);
    }
  }

  function paintCovers(root) {
    root.querySelectorAll('img[data-cover]').forEach(function (el) {
      var id = el.getAttribute('data-cover');
      var job = O.S.covers[id];
      if (!job) return;
      job.then(function (src) {
        if (src) el.src = src;
        else el.classList.remove('skel');
      }).catch(function () { el.classList.remove('skel'); });
    });
  }

  function wireHome() {
    /* 顶栏与搜索行的事件由 wireToolbar() 只绑一次；这里只绑主体区动态内容。 */
    var hc = document.getElementById('onHistClear');
    if (hc) hc.onclick = function () {
      appConfirm('确定清空所有在线阅读历史？', { title: '清空历史', okText: '清空', danger: true }).then(function (ok) {
        if (!ok) return;
        O.histClear();
        renderHome();
      });
    };
    O.wireStoreBtn();

    O.bodyEl().querySelectorAll('.ontab').forEach(function (el) {
      el.onclick = function () {
        O.S.tab = Number(el.getAttribute('data-t'));
        O.S.catOpen = false; O.S.favOpen = false; O.S.histOpen = false;
        O.loadExplore(false);
      };
    });
    O.bodyEl().querySelectorAll('.onmore').forEach(function (el) {
      el.onclick = function () { O.S.expand[Number(el.getAttribute('data-s'))] = 1; renderHome(); };
    });
    O.bodyEl().querySelectorAll('[data-opti]').forEach(function (sel) {
      sel.onchange = function () {
        var v = O.S.view;
        if (!v) return;
        var owner = v.mode === 'search' ? (O.S.inst && O.S.inst.search) : (O.S.inst && O.S.inst.categoryComics);
        var nextOpts = Array.isArray(v.opts) ? v.opts.slice() : optionsFrom(owner && owner.optionList);
        nextOpts[Number(sel.getAttribute('data-opti'))] = sel.value;
        if (v.mode === 'search') O.doSearch(v.q || O.S.q, nextOpts, 1);
        else if (v.mode === 'cat') O.loadCat(v.cat, v.param, 1, nextOpts);
      };
    });
    O.bodyEl().querySelectorAll('.oncell:not(.onfavcell)').forEach(function (el) {
      el.onclick = function (ev) {
        var rd = ev.target.closest('[data-read]');
        if (rd) { ev.stopPropagation(); O.openComic(rd.getAttribute('data-read'), true); return; }
        var fv2 = ev.target.closest('[data-fav]');
        if (fv2) {
          ev.stopPropagation();
          favToggle(findComic(fv2.getAttribute('data-fav')));
          renderHome();
          return;
        }
        O.openComic(el.getAttribute('data-c'));
      };
    });
    O.bodyEl().querySelectorAll('.onfavcell').forEach(function (el) {
      var srcKey = el.getAttribute('data-fs');
      var cid = el.getAttribute('data-fc');
      var k = el.getAttribute('data-fk');
      var cb = el.querySelector('input[data-fsel]');
      if (cb) {
        cb.onclick = function (ev) { ev.stopPropagation(); };
        cb.onchange = function (ev) {
          var sel = O.S.favSel || (O.S.favSel = {});
          if (ev && ev.shiftKey && favSelAnchor && favSelAnchor !== k) {
            var keys = visibleFavKeys();
            var i0 = keys.indexOf(favSelAnchor), i1 = keys.indexOf(k);
            if (i0 >= 0 && i1 >= 0) {
              var a = Math.min(i0, i1), z = Math.max(i0, i1);
              for (var i = a; i <= z; i++) { if (cb.checked) sel[keys[i]] = 1; else delete sel[keys[i]]; }
              favSelAnchor = k;
              syncFavSelUI();
              return;
            }
          }
          if (cb.checked) sel[k] = 1; else delete sel[k];
          favSelAnchor = k;
          syncFavSelUI();
        };
      }
      el.onclick = function (ev) {
        if (ev.target.closest('.cellchk') || ev.target.closest('input[data-fsel]')) return;
        if (ev.target.closest('[data-fdel]')) {
          ev.stopPropagation();
          var all = favAll();
          delete all[favKey(srcKey, cid)];
          if (O.S.favSel) delete O.S.favSel[favKey(srcKey, cid)];
          favSave();
          renderHome();
          return;
        }
        openFav(srcKey, cid);
      };
    });
    O.bodyEl().querySelectorAll('.onhist-row').forEach(function (row) {
      var srcKey = row.getAttribute('data-hs');
      var cid = row.getAttribute('data-hc');
      row.onclick = function (ev) {
        if (ev.target.closest('[data-hdel]')) {
          ev.stopPropagation();
          O.histRemove(srcKey, cid);
          renderHome();
          return;
        }
        openFav(srcKey, cid);
      };
    });
    O.bodyEl().querySelectorAll('[data-cat]').forEach(function (el) {
      el.onclick = function () { O.loadCat(el.getAttribute('data-cat'), el.getAttribute('data-p'), 1); };
    });
    var prev = document.getElementById('onPrev');
    var next = document.getElementById('onNext');
    var v = O.S.view || {};
    if (prev) prev.onclick = function () { O.pageTo(v.page - 1); };
    if (next) next.onclick = function () { O.pageTo(v.page + 1); };
  }

  /* 打开收藏 / 历史里的条目：保持当前的收藏 / 历史视图，不在关闭详情后把人丢回「浏览」。
     跨源时走 pickSource({keepView})，切换源的整个过程中底层都停在收藏 / 历史页。 */
  function openFav(srcKey, id) {
    if (String(O.S.cur) === String(srcKey) && O.S.inst) { O.openComic(id); return; }
    O.pickSource(srcKey, { keepView: true }).then(function () { O.openComic(id); });
  }

  function findComic(id) {
    var v = O.S.view || {};
    var all = (v.comics || []).slice();
    (v.sections || []).forEach(function (s) { all = all.concat(s.comics || []); });
    return all.filter(function (c) { return String(c.id) === String(id); })[0] || { id: id };
  }

  return {
    FAV: FAV, OU: OU, cardHtml: cardHtml, categoryGroups: categoryGroups, checkFavs: checkFavs,
    curSource: curSource, curSourceOf: curSourceOf, esc0: esc0, favAll: favAll, favCount: favCount,
    favFixAll: favFixAll, favHas: favHas, favHtml: favHtml, favInst: favInst, favKey: favKey,
    favList: favList, favPull: favPull, favRefreshCover: favRefreshCover, favSave: favSave,
    favSaveCover: favSaveCover, favToggle: favToggle, findComic: findComic,
    flatChapters: flatChapters, gridHtml: gridHtml, hasCategory: hasCategory, histHtml: histHtml,
    isLeaf: isLeaf, isMapLike: isMapLike, leafTitle: leafTitle, mainHtml: mainHtml,
    openFav: openFav, optionsBarHtml: optionsBarHtml, optionsFrom: optionsFrom,
    pagerHtml: pagerHtml, paintCovers: paintCovers, pairs: pairs, renderHome: renderHome,
    runSearch: runSearch, sectionsHtml: sectionsHtml,
    syncSegs: syncSegs, syncToolbar: syncToolbar, tabsHtml: tabsHtml,
    toolbarHtml: toolbarHtml, focusSearch: focusSearch, wireHome: wireHome, wireToolbar: wireToolbar,
    clearFavSel: clearFavSel, syncFavSelUI: syncFavSelUI
  };
};
