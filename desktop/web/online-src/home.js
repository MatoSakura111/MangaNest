/** 在线源子模块：home.js — 探索页 / 筛选条 / 历史列表 / 新手空态渲染与事件绑定。 */
window.MHONLINE_HOME = function (O) {
  'use strict';
  var OU = window.ONLINE_UTILS;
  var esc0 = OU.esc0;
  var histPendingClear = false;   // 已点清空、尚未到期：先按空列表显示
  var histPendingDel = {};        // 已点移除、尚未到期的历史 key（src#id）

  function safeImgUrl(u) {
    var s = String(u == null ? '' : u).trim();
    return /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(s) ? s : '';
  }

  function iconText(name, label, size) {
    return (window.ICON && typeof window.ICON.text === 'function') ? window.ICON.text(name, label, size || 15) : label;
  }

  function isWeb() {
    if (typeof document !== 'undefined' && document.body && document.body.classList
      && document.body.classList.contains('mh-web')) return true;
    return typeof window !== 'undefined' && typeof window.MHWEB === 'object' && !!window.MHWEB;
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
    var curOpts = Array.isArray(v.opts) ? v.opts : O.optionsFrom(list);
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
    var cover = safeImgUrl(c.__cover ? O.onlineImgThumbUrl(c.__cover, 240) : '');
    var sub = c.subtitle || '';
    var fav = O.favHas(c.id);
    return '<div class="thumbcell oncell" data-c="' + esc0(c.id) + '"'
      + ' data-notip="1" title="' + esc0(c.title || '') + '">'
      + (cover ? '<img class="skel" width="300" height="400" src="' + esc0(cover) + '" loading="lazy" decoding="async" alt="">'
        : '<img class="skel" width="300" height="400" data-cover="' + esc0(c.id) + '" loading="lazy" decoding="async" alt="">')
      + '<div class="tcname">' + esc0(c.title || '（没有书名）') + '</div>'
      + '<div class="tcmeta"><span>' + esc0(sub) + '</span></div>'
      + '<div class="tchover">'
      + '<button type="button" class="primary" data-read="' + esc0(c.id) + '">' + iconText('read', '阅读', 15) + '</button>'
      + (isWeb() ? '' : '<button type="button" data-dl="' + esc0(c.id) + '">' + iconText('download', '下载入库', 15) + '</button>')
      + '<button type="button" class="onfavbtn" data-fav="' + esc0(c.id) + '" title="' + (fav ? '取消收藏' : '收藏') + '">'
      + (fav ? '已收藏' : '收藏') + '</button>'
      + '</div></div>';
  }

  function histHtml() {
    var list = histPendingClear ? [] : O.histList(null).filter(function (h) {
      return !histPendingDel[String(h.s) + '#' + String(h.id)];
    });
    if (!list.length) {
      return '<div class="on-empty compact"><b>还没有阅读记录</b>'
        + '<p>打开任意在线漫画章节开始阅读，会自动记住看到第几话第几页。</p></div>';
    }
    var bar = '<div class="onhistbar"><button type="button" class="ghost small" id="onHistClear">清空历史</button></div>';
    return '<div class="onhistwrap">' + bar + '<div class="onhist-list">' + list.map(function (h) {
      var src = O.curSourceOf(h.s);
      var meta = [src ? src.name : h.s];
      if (h.epTitle) meta.push(h.epTitle);
      if (h.total > 0) meta.push('第 ' + ((Number(h.page) || 0) + 1) + '/' + h.total + ' 页');
      var hcov = safeImgUrl(O.onlineImgThumbUrl(h.cover, 160));
      return '<div class="onhist-row" data-hs="' + esc0(h.s) + '" data-hc="' + esc0(h.id) + '" data-hep="' + esc0(h.ep || '') + '">'
        + '<div class="onhist-cov">' + (hcov ? '<img width="300" height="400" src="' + esc0(hcov) + '" loading="lazy" decoding="async" alt="">' : '') + '</div>'
        + '<div class="onhist-info"><b>' + esc0(h.title || '（没有书名）') + '</b>'
        + '<span>' + esc0(meta.filter(Boolean).join(' · ')) + '</span></div>'
        + '<button class="ghost small" type="button" data-hopen="1">继续</button>'
        + '<button class="ghost iconbtn onhist-del" type="button" data-hdel="1" title="移除记录" aria-label="移除">'
        + O.iconSvg('close') + '</button>'
        + '</div>';
    }).join('') + '</div></div>';
  }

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
    if (O.S.favOpen) return O.favHtml();
    if (O.S.histOpen) return histHtml();
    if (O.S.loading) return '<div class="on-load">' + dotsHtml() + '<em>正在加载内容…</em></div>';
    if (!O.S.inst) return '<p class="on-tip">点击左上角选源，或在源库中启用内置源。</p>';
    if (O.S.catOpen) {
      var groups = O.categoryGroups();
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
      window.dockSetShown(dk0, false);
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
      O.resetFavSel();
    }
    if (h) {
      /* 顶栏常驻：只在结构缺失时建一次，之后只同步文案 / 选中态 / 计数，绝不整块重建。 */
      if (!h.querySelector('#onPickSrc')) { h.innerHTML = O.toolbarInnerHtml(); h.__onWired = 0; }
      O.wireToolbar(h);
      O.syncToolbar(h);
      b.innerHTML = tabsHtml() + '<div class="onmain">' + mainHtml() + '</div>';
    } else {
      b.innerHTML = O.toolbarHtml() + tabsHtml() + '<div class="onmain">' + mainHtml() + '</div>';
      var bh = b.querySelector('.onbar');
      O.wireToolbar(bh);
      O.syncToolbar(bh);
    }
    wireHome();
    paintCovers(b);
    if (h) syncSegs(h);
    syncSegs(b);
    O.bindFavDock();
    O.syncFavSelUI();
    /* 收藏 / 历史是本地记录页：浏览页的报错条不跟过来（切回浏览时照常显示）。 */
    var eb = document.getElementById('onErr');
    if (eb) {
      if (O.S.favOpen || O.S.histOpen) eb.hidden = true;
      else if (O.S.err) eb.hidden = false;
    }
    if (anim && window.ANIM && window.ANIM.paneIn) {
      var m = b.querySelector('.onmain');
      if (m) window.ANIM.paneIn(m, anim);
    }
  }

  function paintCovers(root) {
    root.querySelectorAll('img[data-cover]').forEach(function (el) {
      var id = el.getAttribute('data-cover');
      var job = O.S.covers[id];
      if (!job) return;
      job.then(function (src) {
        if (!el.isConnected) return;
        var safe = safeImgUrl(O.onlineImgThumbUrl(src, 240));
        if (safe) el.src = safe;
        else el.classList.remove('skel');
      }).catch(function () { if (el.isConnected) el.classList.remove('skel'); });
    });
  }

  function wireHome() {
    var b = O.bodyEl();
    var hc = document.getElementById('onHistClear');
    if (hc) hc.onclick = function () {
      if (!O.histList(null).length) return;
      if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
        histPendingClear = true;
        renderHome();
        window.MHUNDO.defer({
          msg: '已清空在线阅读历史',
          run: function () { histPendingClear = false; O.histClear(); renderHome(); },
          cancel: function () { histPendingClear = false; renderHome(); }
        });
        return;
      }
      appConfirm('确定清空所有在线阅读历史？', { title: '清空历史', okText: '清空', danger: true }).then(function (ok) {
        if (!ok) return;
        O.histClear();
        renderHome();
      });
    };
    O.wireStoreBtn();

    b.querySelectorAll('.ontab').forEach(function (el) {
      el.onclick = function () {
        O.S.tab = Number(el.getAttribute('data-t'));
        O.S.catOpen = false; O.S.favOpen = false; O.S.histOpen = false;
        O.loadExplore(false);
      };
    });
    b.querySelectorAll('.onmore').forEach(function (el) {
      el.onclick = function () { O.S.expand[Number(el.getAttribute('data-s'))] = 1; renderHome(); };
    });
    b.querySelectorAll('[data-opti]').forEach(function (sel) {
      sel.onchange = function () {
        var v = O.S.view;
        if (!v) return;
        var owner = v.mode === 'search' ? (O.S.inst && O.S.inst.search) : (O.S.inst && O.S.inst.categoryComics);
        var nextOpts = Array.isArray(v.opts) ? v.opts.slice() : O.optionsFrom(owner && owner.optionList);
        nextOpts[Number(sel.getAttribute('data-opti'))] = sel.value;
        if (v.mode === 'search') O.doSearch(v.q || O.S.q, nextOpts, 1);
        else if (v.mode === 'cat') O.loadCat(v.cat, v.param, 1, nextOpts);
      };
    });
    b.querySelectorAll('.oncell:not(.onfavcell)').forEach(function (el) {
      el.onclick = function (ev) {
        var rd = ev.target.closest('[data-read]');
        if (rd) { ev.stopPropagation(); O.openComic(rd.getAttribute('data-read'), true); return; }
        var dlb = ev.target.closest('[data-dl]');
        if (dlb) {
          ev.stopPropagation();
          var dcom = findComic(dlb.getAttribute('data-dl'));
          if (typeof O.openDownloadDialog === 'function') O.openDownloadDialog({ id: dlb.getAttribute('data-dl'), title: (dcom && dcom.title) || '' });
          return;
        }
        var fv2 = ev.target.closest('[data-fav]');
        if (fv2) {
          ev.stopPropagation();
          O.favToggle(findComic(fv2.getAttribute('data-fav')));
          renderHome();
          return;
        }
        O.openComic(el.getAttribute('data-c'));
      };
    });
    O.wireFavCells(b);
    b.querySelectorAll('.onhist-row').forEach(function (row) {
      var srcKey = row.getAttribute('data-hs');
      var cid = row.getAttribute('data-hc');
      row.onclick = function (ev) {
        if (ev.target.closest('[data-hdel]')) {
          ev.stopPropagation();
          var hk = String(srcKey) + '#' + String(cid);
          var titleEl = row.querySelector('.onhist-info b');
          var hname = (titleEl && titleEl.textContent) || '这条记录';
          if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
            histPendingDel[hk] = 1;
            renderHome();
            window.MHUNDO.defer({
              msg: '已移除阅读记录《' + hname + '》',
              run: function () { delete histPendingDel[hk]; O.histRemove(srcKey, cid); renderHome(); },
              cancel: function () { delete histPendingDel[hk]; renderHome(); }
            });
            return;
          }
          O.histRemove(srcKey, cid);
          renderHome();
          return;
        }
        O.openFav(srcKey, cid);
      };
    });
    b.querySelectorAll('[data-cat]').forEach(function (el) {
      el.onclick = function () { O.loadCat(el.getAttribute('data-cat'), el.getAttribute('data-p'), 1); };
    });
    var prev = document.getElementById('onPrev');
    var next = document.getElementById('onNext');
    var v = O.S.view || {};
    if (prev) prev.onclick = function () { O.pageTo(v.page - 1); };
    if (next) next.onclick = function () { O.pageTo(v.page + 1); };
  }

  function findComic(id) {
    var v = O.S.view || {};
    var all = (v.comics || []).slice();
    (v.sections || []).forEach(function (s) { all = all.concat(s.comics || []); });
    return all.filter(function (c) { return String(c.id) === String(id); })[0] || { id: id };
  }

  return {
    cardHtml: cardHtml, findComic: findComic, gridHtml: gridHtml,
    histHtml: histHtml, mainHtml: mainHtml, optionsBarHtml: optionsBarHtml,
    pagerHtml: pagerHtml, paintCovers: paintCovers, renderHome: renderHome,
    sectionsHtml: sectionsHtml, syncSegs: syncSegs, tabsHtml: tabsHtml,
    wireHome: wireHome
  };
};
