/** 详情子模块：select.js（从 anime-detail.js 拆分）：选择态 / 多选删除 / 全选 / 划选 / 播放队列。 */
window.MHANIME_DETAIL_SELECT = function (D) {
  'use strict';
  var ctx = D.ctx, escPush = D.escPush, wireBrush = D.wireBrush, epHtml = D.epHtml,
      appConfirm = D.appConfirm, post = D.post, toast = D.toast,
      load = D.load, play = D.play;

  /** 每张详情卡各一份：选择态、本地剧集列表与队列都只属于当前卡片。 */
  function create(K) {
    var s = K.s, wrap = K.wrap, epList = K.epList;
    var delBtn = K.delBtn, epModeBtn = K.epModeBtn,
        epAllBtn = K.epAllBtn, epCancelBtn = K.epCancelBtn;
    function osOn() { return K.isOSON(); }
    var selMode = false;
    var selPinned = false;   /* 仅点击「选择」按钮时为 true；直接划选/单击进入的，0 选中自动退出 */
    var selMap = {};
    var selEscPop = null;
    function selPaths() {
      return (s.eps || []).map(function (ep) { return ep && ep.path; })
        .filter(function (p) { return p && selMap[p]; });
    }
    function syncSelUI() {
      var total = (s.eps || []).length;
      var picked = selPaths().length;
      epList.classList.toggle('selecting', selMode);
      if (epModeBtn) epModeBtn.hidden = osOn() || selMode || !total;
      if (epAllBtn) {
        epAllBtn.hidden = osOn() || !selMode || !total;
        epAllBtn.textContent = (total > 0 && picked >= total) ? '全不选' : '全选';
      }
      if (delBtn) {
        delBtn.hidden = osOn() || !picked;
        delBtn.textContent = '删除选中 ' + picked + ' 集';
      }
      if (epCancelBtn) epCancelBtn.hidden = osOn() || !selMode;
    }
    function setSelMode(on, pinned) {
      on = !!on;
      if (on) {
        if (pinned) selPinned = true;
        if (!selMode) {
          selMode = true;
          selEscPop = escPush(function () { setSelMode(false); });
        }
      } else {
        selMode = false;
        selPinned = false;
        selMap = {};
        if (selEscPop) { selEscPop(); selEscPop = null; }
        Array.prototype.forEach.call(epList.querySelectorAll('.eprow.sel'), function (el) {
          el.classList.remove('sel');
        });
      }
      syncSelUI();
    }
    var epJumpSlot = wrap.querySelector('[data-epjump-slot]');
    var localEpCtrl = null;
    function localEpNo(ep, idx) {
      var n = Number(ep && (ep.ep || ep.no));
      return (isFinite(n) && n > 0) ? n : (idx + 1);
    }
    function paintLocalEps(autoScroll) {
      var all = s.eps || [];
      var wi = ctx.seriesWatchInfo ? ctx.seriesWatchInfo(s) : null;
      var focusEp = (wi && (wi.nextEp || wi.lastEp)) || null;
      var focusIdx = -1;
      if (focusEp && focusEp.path) {
        for (var fi = 0; fi < all.length; fi++) {
          if (all[fi] && all[fi].path === focusEp.path) { focusIdx = fi; break; }
        }
      }
      var focusLab = focusIdx >= 0
        ? ('第 ' + localEpNo(all[focusIdx], focusIdx) + ' 集')
        : '';
      if (window.MHEPLIST && !osOn()) {
        localEpCtrl = window.MHEPLIST.mount({
          listEl: epList,
          slotEl: epJumpSlot,
          getScrollBox: K.detScrollBox,
          items: all,
          epNoOf: localEpNo,
          focusIdx: focusIdx,
          focusLabel: focusLab,
          autoScroll: !!autoScroll,
          renderRow: function (ep) { return epHtml(s, ep, wi); },
          onHydrate: function (scope) {
            Array.prototype.forEach.call(scope.querySelectorAll('.eprow[data-path]'), function (row) {
              var p = row.getAttribute('data-path');
              if (p && selMap[p]) row.classList.add('sel');
            });
          }
        });
      } else if (!osOn()) {
        epList.innerHTML = all.map(function (ep) { return epHtml(s, ep, wi); }).join('');
        Array.prototype.forEach.call(epList.querySelectorAll('.eprow[data-path]'), function (row) {
          var p = row.getAttribute('data-path');
          if (p && selMap[p]) row.classList.add('sel');
        });
      }
      syncSelUI();
    }
    function epIsOn(el) { return el.classList.contains('sel'); }
    function epSetOn(el, on) {
      var p = el.getAttribute('data-path');
      if (!p) return;
      el.classList.toggle('sel', !!on);
      if (on) {
        selMap[p] = 1;
        if (!selMode) setSelMode(true, false);
      } else {
        delete selMap[p];
        if (selMode && !selPinned && !selPaths().length) {
          setSelMode(false);
          return;
        }
      }
      syncSelUI();
    }
    if (epModeBtn) epModeBtn.onclick = function () { setSelMode(true, true); };
    if (epCancelBtn) epCancelBtn.onclick = function () { setSelMode(false); };
    if (epAllBtn) {
      epAllBtn.onclick = function () {
        var all = (s.eps || []).map(function (ep) { return ep && ep.path; }).filter(Boolean);
        var allOn = all.length > 0 && selPaths().length >= all.length;
        selMap = {};
        if (!allOn) all.forEach(function (p) { selMap[p] = 1; });
        if (allOn && !selPinned) {
          setSelMode(false);
          return;
        }
        Array.prototype.forEach.call(epList.querySelectorAll('.eprow[data-path]'), function (row) {
          var p = row.getAttribute('data-path');
          row.classList.toggle('sel', !!(p && selMap[p]));
        });
        syncSelUI();
      };
    }
    /* clickToggle 必须关掉：否则它在捕获阶段就 toggle 并吞掉 click，
       下面的 185ms 分发器根本收不到第一下。 */
    wireBrush(epList, '.eprow', epIsOn, epSetOn, false);
    delBtn.onclick = function () {
      var paths = selPaths();
      if (!paths.length) return;
      var gone = {};
      paths.forEach(function (p) {
        gone[String(p || '').replace(/\//g, '\\').toLowerCase()] = 1;
      });
      var snapEps = (s.eps || []).slice();
      var snapSel = Object.assign({}, selMap);
      var snapSelMode = selMode;
      function paintEps() {
        s.count = s.eps.length;
        s.bytes = s.eps.reduce(function (acc, ep) { return acc + (Number(ep && ep.size) || 0); }, 0);
        var cntEl = wrap.querySelector('[data-dlrn-count]');
        if (cntEl) {
          cntEl.setAttribute('data-local', '共 ' + s.count + ' 集');
          if (!osOn()) cntEl.textContent = '共 ' + s.count + ' 集';
        }
        var bytesEl = wrap.querySelector('[data-bytes-fact]');
        if (bytesEl && !s.online) bytesEl.textContent = fmtBytes(s.bytes);
        if (!selPaths().length) setSelMode(false);
        paintLocalEps(false);
        K.paintAirBadge();
      }
      function dropPaths(goneMap) {
        s.eps = (s.eps || []).filter(function (ep) {
          var k = String((ep && ep.path) || '').replace(/\//g, '\\').toLowerCase();
          return !goneMap[k];
        });
        Object.keys(selMap).forEach(function (p) {
          if (goneMap[String(p || '').replace(/\//g, '\\').toLowerCase()]) delete selMap[p];
        });
      }
      function sendDelete() {
        post('/api/anime/delete', { paths: paths }).then(function (r) {
          if (!r || !r.ok) {
            toast('没删成：' + ((r && r.failed && r.failed[0] && r.failed[0].why)
              || (r && r.error) || '未知原因'), 4800);
            load();
            return;
          }
          var removedList = (Array.isArray(r.removedPaths) && r.removedPaths.length)
            ? r.removedPaths : paths;
          var gone2 = {};
          removedList.forEach(function (p) {
            gone2[String(p || '').replace(/\//g, '\\').toLowerCase()] = 1;
          });
          dropPaths(gone2);
          paintEps();
          var parts = [];
          if (r.deleted > 0) parts.push('已删 ' + r.deleted + ' 集本地文件（回收站可还原）');
          if (r.pruned > 0) parts.push('清理 ' + r.pruned + ' 条本地已删的失效记录');
          if (r.failed && r.failed.length) {
            parts.push('失败 ' + r.failed.length + ' 集（' + (r.failed[0].why || '未知原因') + '）');
          }
          if (parts.length) toast(parts.join(' · '), 5200);
          load();
        }).catch(function (e) { toast('没删成：' + ((e && e.message) || e), 4500); load(); });
      }
      if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
        /* 界面先移除；6 秒内点撤回即恢复，不到期不发删除请求。 */
        dropPaths(gone);
        paintEps();
        window.MHUNDO.defer({
          msg: '已删除 ' + paths.length + ' 集',
          run: sendDelete,
          cancel: function () {
            s.eps = snapEps;
            selMap = snapSel;
            if (snapSelMode) setSelMode(true, false);
            paintEps();
          }
        });
        return;
      }
 /*：列表里只剩本地剧集（「未下载」行已随旧在线播放删掉），所以只剩一条路：
         本地文件丢进 Windows 回收站，可还原。 */
      appConfirm('选中的 ' + paths.length + ' 集有本地文件 → 丢进 **Windows 回收站**（可还原）')
        .then(function (yes) {
          if (!yes) return;
          dropPaths(gone);
          paintEps();
          sendDelete();
        });
    };
 /* ★ 单击 / 双击照漫画库（也是本文件动画卡片 定稿）那套 185ms 分发，
       别自己调这个数：单击延迟 185ms 才选中，期间来了第二下就把定时器清掉、
       一次都不勾；手速慢到第一下已经勾上的，双击时再兜一层撤销。
       于是 单击=选中 / 拖动=批量划选 / 双击=播放，三者互不打架。 */
    var epClickT = 0;
    var epLastClick = null;
    function epKey(row) {
      return row.getAttribute('data-path') || '';
    }
    function epSingle(row) {
      /* 选择模式下单击立即勾选（0ms 延迟），不再等 185ms 区分双击 */
      if (selMode) {
        epSetOn(row, !epIsOn(row));
        return;
      }
      var was = epIsOn(row);
      clearTimeout(epClickT);
      epClickT = setTimeout(function () {
        epSetOn(row, !was);
        epLastClick = { key: epKey(row), was: was, at: Date.now() };
      }, 185);
    }
    /* 把整季列表交给播放器：播放器里的「选集」抽屉和上下集按钮都读它。
       播放动作还是走这里的 play()，所以本地/在线的差别不外泄。 */
    function syncQueue(activeRow) {
      if (!window.MHPLAYER || !window.MHPLAYER.setQueue) return;
      var all = (s.eps || []).filter(function (ep) { return ep && ep.path; });
      if (all.length < 2) { window.MHPLAYER.setQueue([], 0, null); return; }
      var seenMap = (ctx.data && ctx.data() && ctx.data().seen) || {};
      var activePath = activeRow ? activeRow.getAttribute('data-path') : '';
      var idx = 0;
      var items = all.map(function (ep, i) {
        if (activePath && ep.path === activePath) idx = i;
        var n = localEpNo(ep, i);
        return {
          label: '第 ' + n + ' 集',
          full: String(ep.name || ''),
          path: ep.path,
          seen: !!seenMap[ep.path]
        };
      });
      window.MHPLAYER.setQueue(items, idx, function (i) {
        var row = (localEpCtrl && localEpCtrl.ensureIdx(i))
          || epList.querySelector('.eprow[data-path="' + String(items[i].path).replace(/["\\]/g, '\\$&') + '"]');
        play(items[i].path, row || null);
      });
    }

    function epDouble(row) {
      clearTimeout(epClickT);
      /* 两次点击间隔超过 185ms 时，第一下的选中已经跑过了 —— 撤销到点之前。 */
      if (epLastClick && epLastClick.key === epKey(row)
          && Date.now() - epLastClick.at < 600) {
        epSetOn(row, !!epLastClick.was);
        if (!epLastClick.was && !selPaths().length) setSelMode(false);
        epLastClick = null;
      }
      var path = row.getAttribute('data-path');
      if (path) { syncQueue(row); play(path, row); }
    }
 /*：只听本地剧集列表 —— 在线那一页的行在 .anosrchost 里，
       不能让它也被本地这套选择/播放逻辑命中（两套手势会互相打架）。 */
    epList.addEventListener('click', function (ev) {
      var row = ev.target.closest && ev.target.closest('.eprow');
      if (!row) return;
      /* 播放图标是一颗真按钮：点它就播，不再等 185ms 的单击选中分发 */
      if (ev.target.closest && ev.target.closest('.epplay')) {
        ev.preventDefault();
        epDouble(row);
        return;
      }
      epSingle(row);
    });
    epList.addEventListener('dblclick', function (ev) {
      var row = ev.target.closest && ev.target.closest('.eprow');
      if (!row) return;
      /* 图标自己已经播了；主动进入选择模式后双击不再误触播放（慢双击撤销除外） */
      var slowDbl = epLastClick && epLastClick.key === epKey(row) && Date.now() - epLastClick.at < 600;
      if ((selMode && !slowDbl) || (ev.target.closest && ev.target.closest('.epplay'))) {
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      epDouble(row);
    });

    return {
      paintLocalEps: paintLocalEps,
      setSelMode: setSelMode,
      syncQueue: syncQueue,
      ensureRow: function (idx) {
        return (localEpCtrl && idx >= 0) ? localEpCtrl.ensureIdx(idx) : null;
      },
      destroyList: function (arg) {
        if (localEpCtrl) { localEpCtrl.destroy(arg); localEpCtrl = null; }
      },
      releaseEsc: function () {
        if (selEscPop) { selEscPop(); selEscPop = null; }
      }
    };
  }
  return { create: create };
};
