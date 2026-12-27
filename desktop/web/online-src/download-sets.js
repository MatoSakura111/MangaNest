/** 在线下载子模块：download-sets.js — 下载入库后合集自动登记与对账（幂等合并同名合集）。 */
window.MHONLINE_DL_SETS = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var isBatchRunning, isWebClient, loadSubsDoc, parseChapterNo, refreshShelfUI;

  /* ---------------- 合集自动登记（下载入库后折成书名合集卡） ---------------- */

  function normPathKey(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function pathDirOf(p) {
    var n = normPathKey(p);
    var idx = n.lastIndexOf('/');
    return idx > 0 ? n.slice(0, idx) : '';
  }

  function fileNameOf(p) {
    var s = String(p == null ? '' : p).replace(/\\/g, '/');
    var idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function normTitle(s) {
    return String(s == null ? '' : s).toLowerCase()
      .replace(/[\s\-_:：·.。!！?？()（）\[\]【】]/g, '');
  }

  function bookKeyOf(b) {
    if (!b) return '';
    try {
      if (typeof window !== 'undefined' && window.SETVIEW && typeof window.SETVIEW.keyOf === 'function') {
        var sk = window.SETVIEW.keyOf(b);
        if (sk) return String(sk);
      }
    } catch (e) { }
    if (b.key) return String(b.key);
    var p = b.path || b.folder || '';
    if (!p) return '';
    var norm = normPathKey(p);
    var isFile = !!b.archiveFile || /\.(?:zip|cbz|pdf|rar|7z|tar|gz|cbr)$/i.test(norm);
    return (isFile ? 'p:' : 'f:') + norm;
  }

  function collectKeysFromBooks(books) {
    var rows = [];
    (books || []).forEach(function (b) {
      var key = bookKeyOf(b);
      if (!key) return;
      var p = String(b.path || b.folder || '');
      var label = String(b.title || b.name || fileNameOf(p));
      var no = parseChapterNo(label, p);
      rows.push({ key: key, no: no, label: label });
    });
    rows.sort(function (a, b) {
      var na = a.no != null ? Number(a.no) : NaN;
      var nb = b.no != null ? Number(b.no) : NaN;
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
      if (!isNaN(na) && isNaN(nb)) return -1;
      if (isNaN(na) && !isNaN(nb)) return 1;
      var c = a.label.localeCompare(b.label, 'zh-Hans-CN', { numeric: true });
      return c !== 0 ? c : a.key.localeCompare(b.key);
    });
    var out = [], seen = {};
    rows.forEach(function (r) { if (!seen[r.key]) { seen[r.key] = 1; out.push(r.key); } });
    return out;
  }

  function collectKeysForDir(books, dir) {
    var nd = normPathKey(dir);
    if (!nd) return [];
    var scoped = (books || []).filter(function (b) {
      var p = String(b.path || b.folder || '');
      if (!p) return false;
      var isFile = !!b.archiveFile || /\.(?:zip|cbz|pdf|rar|7z|tar|gz|cbr)$/i.test(p);
      if (!isFile) return false;
      return pathDirOf(p) === nd;
    });
    return collectKeysFromBooks(scoped);
  }

  function sameKeyList(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /** 纯函数：给定本次这组书的 keys 与已有 sets，算应更新/新建的合集（幂等、不重复同名）。 */
  function planDownloadedSet(title, bookKeys, existingSets) {
    var keys = [], seen = {};
    (bookKeys || []).forEach(function (k) {
      var s = String(k == null ? '' : k).trim();
      if (!s || seen[s]) return;
      seen[s] = 1;
      keys.push(s);
    });
    var name = String(title || '').trim() || '合集';
    var sets = Array.isArray(existingSets) ? existingSets : [];
    if (!keys.length) return { action: 'none', keys: keys };
    var overlap = [];
    sets.forEach(function (s) {
      var sk = (s && Array.isArray(s.keys)) ? s.keys.map(String) : [];
      var n = 0;
      keys.forEach(function (k) { if (sk.indexOf(k) >= 0) n++; });
      if (n > 0) overlap.push({ s: s, n: n });
    });
    overlap.sort(function (a, b) { return b.n - a.n; });
    var sameName = sets.filter(function (s) {
      return s && String(s.name || '').trim().toLowerCase() === name.toLowerCase();
    })[0] || null;
    var target = overlap.length ? overlap[0].s : sameName;
    if (!target) {
      if (keys.length < 2) return { action: 'none', keys: keys };
      return { action: 'create', name: name, keys: keys };
    }
    var oldKeys = (Array.isArray(target.keys) ? target.keys : []).map(String);
    var merged = oldKeys.slice();
    keys.forEach(function (k) { if (merged.indexOf(k) < 0) merged.push(k); });
    if (merged.length < 2) return { action: 'none', keys: merged };
    if (sameKeyList(merged, oldKeys)) return { action: 'none', setId: target.id, keys: merged };
    var keepName = String(target.name || '').trim() || name;
    return { action: 'update', setId: target.id, name: keepName, keys: merged };
  }

  function applyDownloadedSetPlan(plan, api) {
    if (!plan || plan.action === 'none' || !api) return false;
    if (plan.action === 'create') {
      if (typeof api.create !== 'function') return false;
      return !!api.create(plan.name, plan.keys);
    }
    if (plan.action === 'update') {
      if (typeof api.setKeys !== 'function') return false;
      var ok = api.setKeys(plan.setId, plan.keys);
      if (plan.name && typeof api.byId === 'function' && typeof api.rename === 'function') {
        var cur = api.byId(plan.setId);
        if (cur && String(cur.name || '') !== String(plan.name)) {
          try { api.rename(plan.setId, plan.name); } catch (e) { }
        }
      }
      return !!ok;
    }
    return false;
  }

  async function syncDownloadedSets(opts) {
    opts = opts || {};
    var api = opts.setsApi || (typeof window !== 'undefined' && window.LIBSET) || (typeof LIBSET !== 'undefined' ? LIBSET : null);
    if (!api || typeof api.all !== 'function') return false;
    if (typeof api.load === 'function') {
      try { await api.load(); } catch (e) { }
    }
    var books = opts.books || ((typeof window !== 'undefined' && window.LIB && window.LIB.books) || []);
    var title = opts.title || '';
    var dir = opts.dir || '';
    var keys = opts.keys ? opts.keys.slice() : (dir ? collectKeysForDir(books, dir) : []);
    var plan = planDownloadedSet(title, keys, api.all());
    var changed = applyDownloadedSetPlan(plan, api);
    if (changed && !opts.noRefresh) refreshShelfUI();
    return changed;
  }

  var RECON_T = null;
  async function reconcileDownloadedSets() {
    if (isWebClient()) return false;
    if (isBatchRunning()) return false;
    try {
      if (typeof window === 'undefined' || !window.LIBSET || typeof window.LIBSET.all !== 'function') return false;
      var books = (window.LIB && window.LIB.books) || [];
      if (!books.length) return false;
      var doc = await loadSubsDoc();
      var subs = doc.subs || [];
      var changed = false;
      for (var i = 0; i < subs.length; i++) {
        var sub = subs[i];
        if (!sub || !sub.chapters) continue;
        var recZips = {};
        Object.keys(sub.chapters).forEach(function (k) {
          var z = sub.chapters[k] && sub.chapters[k].zip;
          if (z) recZips[normPathKey(z)] = true;
        });
        var nd = normPathKey(sub.destDir || '');
        var scoped = books.filter(function (b) {
          var p = normPathKey(b.path || b.folder || '');
          if (!p) return false;
          if (recZips[p]) return true;
          if (nd && p.indexOf(nd + '/') === 0) return true;
          return false;
        });
        if (scoped.length < 2) continue;
        var keys = collectKeysFromBooks(scoped);
        var plan = planDownloadedSet(sub.title, keys, window.LIBSET.all());
        if (applyDownloadedSetPlan(plan, window.LIBSET)) changed = true;
      }
      if (changed) refreshShelfUI();
      return changed;
    } catch (e) { return false; }
  }

  function scheduleSetsReconcile() {
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
    if (RECON_T) return;
    RECON_T = window.setTimeout(function () {
      RECON_T = null;
      reconcileDownloadedSets().catch(function () { });
    }, 900);
  }

  return {
    applyDownloadedSetPlan: applyDownloadedSetPlan,
    bookKeyOf: bookKeyOf,
    collectKeysForDir: collectKeysForDir,
    collectKeysFromBooks: collectKeysFromBooks,
    fileNameOf: fileNameOf,
    normPathKey: normPathKey,
    normTitle: normTitle,
    pathDirOf: pathDirOf,
    planDownloadedSet: planDownloadedSet,
    reconcileDownloadedSets: reconcileDownloadedSets,
    sameKeyList: sameKeyList,
    scheduleSetsReconcile: scheduleSetsReconcile,
    syncDownloadedSets: syncDownloadedSets,
    _wire: function () {
      isBatchRunning = D.isBatchRunning; isWebClient = D.isWebClient; loadSubsDoc = D.loadSubsDoc; parseChapterNo = D.parseChapterNo; refreshShelfUI = D.refreshShelfUI;
    },
  };
};
