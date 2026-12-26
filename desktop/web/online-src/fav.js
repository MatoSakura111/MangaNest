/** 在线源子模块：fav.js — 收藏存储封装 / 收藏网格 / 多选批量条 / 封面补拉监听。 */
window.MHONLINE_FAV = function (O) {
  'use strict';
  var OU = window.ONLINE_UTILS;
  var esc0 = OU.esc0;
  var flatChapters = OU.flatChapters;

  function safeImgUrl(u) {
    var s = String(u == null ? '' : u).trim();
    return /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(s) ? s : '';
  }

  var FAV = window.ONLINE_FAV({
    S: O.S, api: api, post: post,
    renderHome: function (anim) { return O.renderHome(anim); },
    loadInst: function (k) { return O.loadInst(k); },
    coverSpec: O.coverSpec, flatChapters: flatChapters, toast: toast
  });
  var favAll = FAV.all, favPull = FAV.pull, favSave = FAV.save;
  var favKey = FAV.key, favHas = FAV.has, favCount = FAV.count;
  var favList = FAV.list, favSaveCover = FAV.saveCover, favInst = FAV.inst;
  var favRefreshCover = FAV.refreshCover, favFixAll = FAV.fixAll;
  var favToggle = FAV.toggle, checkFavs = FAV.check;

  /* 收藏卡片副标题：全源视图显示「源名 · 副标」，当前源视图不重复源名。 */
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
        + '<p>在漫画卡片或详情页点「收藏」，记录保存在本机。</p></div>';
    }
    var sel = O.S.favSel || {};
    return '<div class="thumbgrid ongrid">' + list.map(function (f) {
      var src = O.curSourceOf(f.s);
      var k = favKey(f.s, f.id);
      var on = !!sel[k];
      var cov = safeImgUrl(O.onlineImgThumbUrl(f.cover, 240));
      var upN = Number(f.up) || 0;
      return '<div class="thumbcell oncell onfavcell' + (on ? ' sel' : '') + '" data-fs="' + esc0(f.s) + '"'
        + ' data-fc="' + esc0(f.id) + '" data-fk="' + esc0(k) + '" data-notip="1" title="' + esc0(f.title || '') + '">'
        + '<label class="check chk cellchk" title="选中这一本">'
        + '<input type="checkbox" data-fsel="1"' + (on ? ' checked' : '') + '><span></span></label>'
        + '<img class="skel" width="300" height="400" src="' + esc0(cov) + '" loading="lazy" decoding="async" alt=""'
        + ' data-fkey="' + esc0(k) + '"'
        + ' data-fsrc="' + esc0(f.s) + '" data-fid="' + esc0(f.id) + '">'
        + '<div class="tcname">' + esc0(f.title || '（没有书名）')
        + (upN > 0 ? '<b class="onup" title="比上次多 ' + upN + ' 话">+' + upN + '</b>' : '')
        + '</div>'
        + '<div class="tcmeta"><span>' + esc0(favMetaText(f, src, showAll)) + '</span></div>'
        + '<div class="tchover">'
        + '<button type="button" class="primary" data-fopen="1">详情</button>'
        + '<button type="button" data-fdel="1" title="取消收藏">取消收藏</button>'
        + '</div></div>'
        + '</div>';
    }).join('') + '</div>';
  }

  function favHtml() {
    var showAll = !!O.S.favAllSources;
    var list = favList(showAll);
    return '<div class="onfavwrap"><div id="onFavList">' + favListHtml(list, showAll) + '</div></div>';
  }

  /* ---- 收藏多选：复用本地库卡片勾选框 + 底部批量条 ---- */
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
        O.renderHome();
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

  function resetFavSel() {
    O.S.favSel = {};
    favSelAnchor = '';
  }

  function clearFavSel() {
    resetFavSel();
    window.dockSetShown(document.getElementById('onBatchActs'), false);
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
      window.dockSetShown(dock, !!(O.S.favOpen && n > 0));
      var cnt = document.getElementById('onSelCount');
      if (cnt) cnt.textContent = String(n);
    }
    if (typeof window.syncDrawerLock === 'function') { try { window.syncDrawerLock(); } catch (e) {} }
  }

  function wireFavCells(root) {
    if (!root) return;
    root.querySelectorAll('.onfavcell').forEach(function (el) {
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
          O.renderHome();
          return;
        }
        if (ev.target.closest('[data-fopen]')) { ev.stopPropagation(); openFav(srcKey, cid); return; }
        openFav(srcKey, cid);
      };
    });
  }

  /* 打开收藏 / 历史条目并保持当前视图，跨源走 keepView。 */
  function openFav(srcKey, id) {
    if (String(O.S.cur) === String(srcKey) && O.S.inst) { O.openComic(id); return; }
    O.pickSource(srcKey, { keepView: true }).then(function () {
      if (String(O.S.cur) === String(srcKey) && O.S.inst) O.openComic(id);
    });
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

  return {
    FAV: FAV, bindFavDock: bindFavDock, checkFavs: checkFavs, clearFavSel: clearFavSel,
    favAll: favAll, favCount: favCount, favFixAll: favFixAll, favHas: favHas,
    favHtml: favHtml, favInst: favInst, favKey: favKey, favList: favList,
    favPull: favPull, favRefreshCover: favRefreshCover, favSave: favSave,
    favSaveCover: favSaveCover, favToggle: favToggle, openFav: openFav,
    resetFavSel: resetFavSel, syncFavSelUI: syncFavSelUI, wireFavCells: wireFavCells
  };
};
