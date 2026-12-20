/** 在线源子模块：picker.js — 原生风格在线源弹层（已装 / 源库 / 导入 + 并行连通探测）。 */
window.MHONLINE_PICKER = function (O) {
  'use strict';

  var CLOSE_SVG = '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">'
    + '<path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function isMobileBody() {
    return !!(document.body && document.body.classList.contains('mh-mobile'));
  }

  function nameOf(k) {
    var row = O.S.sources.filter(function (x) { return x.key === k; })[0];
    return row ? row.name : k;
  }

  function svgIcon(kind) {
    if (kind === 'star') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.4l2.36 4.8 5.29.77-3.83 3.73.9 5.27L12 16.48l-4.72 2.49.9-5.27L4.35 9.97l5.29-.77z"/></svg>';
    }
    if (kind === 'gear') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/>'
        + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>';
    }
    if (kind === 'grip') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true">'
        + '<circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/>'
        + '<circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/>'
        + '<circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>';
    }
    if (kind === 'search') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7.1" cy="7.1" r="4.5"/>'
        + '<path d="M10.5 10.5 14 14"/></svg>';
    }
    return '';
  }

  function probeBadgeHtml(key, cat) {
    var map = O.S.probe || {};
    var p = map[key];
    if (!p) {
      if (cat === 'selfhost') return '<span class="onhub-ping muted"><i></i>需配置</span>';
      return '';
    }
    if (p.ok) {
      var ms = Number(p.ms) || 0;
      var cls = ms > 2500 ? 'slow' : 'up';
      return '<span class="onhub-ping ' + cls + '" title="状态 ' + (p.status || 200)
        + (p.via ? (' · ' + O.esc0(p.via)) : '') + '"><i></i>' + ms + 'ms</span>';
    }
    if (p.reason === 'login') return '<span class="onhub-ping slow" title="需要登录账号"><i></i>需登录</span>';
    if (p.reason === 'cf' || p.reason === 'deny') return '<span class="onhub-ping slow" title="源站限制或人机验证"><i></i>受限</span>';
    if (p.reason === 'limit') return '<span class="onhub-ping slow" title="触发源站限流"><i></i>限流</span>';
    return '<span class="onhub-ping down" title="' + O.esc0(p.error || '当前网络无法连通') + '"><i></i>不可达</span>';
  }

  function openSourceHub(initialTab, initialSub) {
    O.S.probe = O.S.probe || {};
    var tab0 = initialTab || (O.S.sources.length ? 'installed' : 'store');
    if (tab0 === 'store' && initialSub === 'import') tab0 = 'import';

    var st = {
      tab: tab0,
      q: '',
      cat: 'all',
      manage: false,
      del: {},
      focusIdx: -1,
      probing: false,
      seedItems: null,
      seedCat: 'rec',
      seedQ: '',
      seedBusy: false,
      seedErr: '',
      repo: null,
      repoQ: '',
      repoBusy: false,
      repoErr: '',
      impUrl: '',
      impBusy: false,
      impErr: '',
      installing: {}
    };

    var wrap = document.createElement('div');
    wrap.className = 'modal onhub';
    var escPop = null, sortable = null, dragY = null, rafScroll = 0, dragEndAt = 0;
    var scrollHost = null, changedSources = false;
    document.body.appendChild(wrap);

    function stopAutoScroll() {
      dragY = null;
      if (rafScroll) { cancelAnimationFrame(rafScroll); rafScroll = 0; }
    }

    function autoScrollTick() {
      rafScroll = 0;
      if (dragY == null || !scrollHost) return;
      var r = scrollHost.getBoundingClientRect();
      var EDGE = 84, STEP = 18, dy = 0;
      if (dragY < r.top + EDGE) dy = -STEP * Math.min(1, (r.top + EDGE - dragY) / EDGE);
      else if (dragY > r.bottom - EDGE) dy = STEP * Math.min(1, (dragY - r.bottom + EDGE) / EDGE);
      if (dy) scrollHost.scrollTop += dy;
      rafScroll = requestAnimationFrame(autoScrollTick);
    }

    function destroySortable() {
      stopAutoScroll();
      if (sortable && typeof sortable.destroy === 'function') {
        try { sortable.destroy(); } catch (e) {}
      }
      sortable = null;
    }

    function close() {
      destroySortable();
      if (escPop) { escPop(); escPop = null; }
      if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
      else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      if (changedSources && !O.S.cur && O.S.sources.length) O.pickSource(O.S.sources[0].key);
      else if (changedSources) O.renderHome();
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;

    function filteredInstalled() {
      var list = O.uiOrdered(O.S.sources);
      var q = st.q.trim().toLowerCase();
      return list.filter(function (s) {
        var meta = O.metaForSource(s);
        if (!st.manage && st.cat === 'rec' && !meta.rec) return false;
        if (!st.manage && st.cat !== 'all' && st.cat !== 'rec' && meta.cat !== st.cat) return false;
        if (!q) return true;
        return (s.name || '').toLowerCase().indexOf(q) >= 0
          || (s.key || '').toLowerCase().indexOf(q) >= 0
          || (meta.desc || '').toLowerCase().indexOf(q) >= 0
          || (meta.catLabel || '').toLowerCase().indexOf(q) >= 0;
      });
    }

    function runProbe() {
      if (st.probing) return;
      var items = [];
      O.S.sources.forEach(function (s) {
        var meta = O.metaForSource(s);
        if (meta.probe) items.push({ key: s.key, url: meta.probe });
      });
      if (!items.length) { toast('没有可探测的公开源', 2200); return; }
      st.probing = true;
      paint();
      post('/api/online/probe', { items: items }).then(function (r) {
        st.probing = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) { toast((r && r.error) || '连通性检测失败', 3200); paint(); return; }
        var res = r.results || {};
        var okN = 0;
        Object.keys(res).forEach(function (k) {
          O.S.probe[k] = res[k];
          if (res[k] && res[k].ok) okN++;
        });
        toast('检测完成：' + okN + ' / ' + items.length + ' 个源可直连', 2600);
        paint();
      }).catch(function (e) {
        st.probing = false;
        if (!wrap.parentNode) return;
        toast('连通性检测失败：' + ((e && e.message) || e), 3200);
        paint();
      });
    }

    function loadSeed(force) {
      if (st.seedBusy || (st.seedItems && !force)) return;
      st.seedBusy = true; st.seedErr = '';
      paint();
      api('/api/online/seed').then(function (r) {
        st.seedBusy = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) st.seedErr = (r && r.error) || '读不到内置源库';
        else st.seedItems = r.items || [];
        paint();
      }).catch(function (e) {
        st.seedBusy = false;
        if (!wrap.parentNode) return;
        st.seedErr = '读不到内置源库：' + ((e && e.message) || e);
        paint();
      });
    }

    function installSeedKeys(keys, all) {
      var label = all ? 'all' : keys.join(',');
      if (st.installing[label]) return;
      st.installing[label] = 1;
      paint();
      post('/api/online/install_seed', { keys: keys, all: !!all }).then(function (r) {
        delete st.installing[label];
        if (!r || r.ok === false) { toast((r && r.error) || '安装失败', 3600); paint(); return; }
        changedSources = true;
        toast('已安装 ' + (r.installed || 0) + ' 个源', 2400);
        O.refresh().then(function () { st.seedItems = null; loadSeed(true); });
      }).catch(function (e) {
        delete st.installing[label];
        toast('安装失败：' + ((e && e.message) || e), 3600);
        paint();
      });
    }

    function loadRepo(url) {
      if (!url || st.repoBusy) return;
      st.repoBusy = true; st.repoErr = '';
      paint();
      post('/api/online/install', { url: url }).then(function (r) {
        st.repoBusy = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) { st.repoErr = (r && r.error) || '仓库拉取失败'; paint(); return; }
        if (r.repo) {
          st.repo = r; st.repoQ = '';
          if (url && !O.S.repos.some(function (x) { return x && x.url === url; })) {
            O.S.repos.push({ url: url, count: r.count || (r.items || []).length });
          }
          paint();
          return;
        }
        changedSources = true;
        toast('已安装：' + ((r.item && r.item.name) || ''), 2600);
        O.refresh().then(paint);
      }).catch(function (e) {
        st.repoBusy = false;
        if (!wrap.parentNode) return;
        st.repoErr = '仓库拉取失败：' + ((e && e.message) || e);
        paint();
      });
    }

    function installSingle(payload, tagKey) {
      if (st.installing[tagKey]) return;
      st.installing[tagKey] = 1;
      paint();
      post('/api/online/install', payload).then(function (r) {
        delete st.installing[tagKey];
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) {
          st.impErr = (r && r.error) || '导入失败';
          toast(st.impErr, 3600); paint(); return;
        }
        if (r.repo) { st.tab = 'store'; st.repo = r; st.repoQ = ''; st.impErr = ''; paint(); return; }
        changedSources = true;
        st.impErr = ''; st.impUrl = '';
        toast('已安装：' + ((r.item && r.item.name) || ''), 2600);
        O.refresh().then(function () {
          if (!O.S.cur && r.item && r.item.key) { close(); O.pickSource(r.item.key); return; }
          paint();
        });
      }).catch(function (e) {
        delete st.installing[tagKey];
        st.impErr = '导入失败：' + ((e && e.message) || e);
        toast(st.impErr, 3600); paint();
      });
    }

    function installedCatChipsHtml() {
      if (st.manage || O.S.sources.length < 4) return '';
      var has = {};
      var hasRec = false;
      O.S.sources.forEach(function (s) {
        var m = O.metaForSource(s);
        has[m.cat] = 1;
        if (m.rec) hasRec = true;
      });
      var cats = ['all'];
      if (hasRec) cats.push('rec');
      ['main', 'official', 'selfhost', 'nsfw'].forEach(function (c) {
        if (has[c]) cats.push(c);
      });
      if (cats.length <= 2) return '';
      return '<div class="onhub-cats">' + cats.map(function (c) {
        return '<button class="afwchip' + (st.cat === c ? ' on' : '') + '" type="button" data-icat="' + c + '">'
          + O.esc0(O.catLabel(c)) + '</button>';
      }).join('') + '</div>';
    }

    function installedHtml() {
      var list = filteredInstalled();
      var defKey = (O.uiRow && O.uiRow.def) || '';
      var selCount = Object.keys(st.del).filter(function (k) { return st.del[k]; }).length;
      if (!O.S.sources.length) {
        return '<div class="onhub-empty"><b>还没有已装源</b>'
          + '<p>切到上方「源库」，一键启用内置推荐源即可开始浏览。</p>'
          + '<button class="primary small" type="button" data-go-tab="store">浏览内置源库</button></div>';
      }
      var top = '<div class="onhub-tools">'
        + '<div class="rtsearch onhub-search">' + svgIcon('search')
        + '<input id="onHubQ" type="search" placeholder="筛选已装源"'
        + ' value="' + O.esc0(st.q) + '" autocomplete="off"></div>'
        + (!st.manage
          ? '<button class="ghost small" type="button" id="onHubProbe"' + (st.probing ? ' disabled' : '') + '>'
            + (st.probing ? '检测中…' : '检测连通') + '</button>' : '')
        + '<button class="ghost small' + (st.manage ? ' on' : '') + '" type="button" id="onHubManage">'
        + (st.manage ? '完成' : '管理') + '</button></div>';

      if (st.manage) {
        var batch = '<div class="onhub-batch"><span class="on-sub">拖动左侧把手调整顺序，勾选后可批量删除</span>'
          + '<span class="sp"></span>'
          + '<button class="ghost small" type="button" id="onSelAll">全选</button>'
          + '<button class="ghost small" type="button" id="onSelNone">全不选</button>'
          + '<button class="danger small" type="button" id="onDelGo"' + (selCount ? '' : ' disabled') + '>'
          + (selCount ? ('删除选中 ' + selCount) : '删除选中') + '</button></div>';
        var mrows = list.map(function (s) {
          var meta = O.metaForSource(s);
          return '<div class="onhub-mrow" data-k="' + O.esc0(s.key) + '">'
            + '<span class="onhub-grip" title="按住拖动排序">' + svgIcon('grip') + '</span>'
            + '<div class="onhub-info"><div class="onhub-line"><b>' + O.esc0(s.name) + '</b>'
            + '<span class="onhub-ver">' + O.esc0(meta.catLabel) + (s.version ? (' · v' + O.esc0(s.version)) : '') + '</span></div>'
            + (meta.desc ? '<p class="onhub-desc">' + O.esc0(meta.desc) + '</p>' : '') + '</div>'
            + '<label class="onhub-ck" title="勾选以删除"><input type="checkbox" data-ck="' + O.esc0(s.key) + '"'
            + (st.del[s.key] ? ' checked' : '') + '></label></div>';
        }).join('');
        return top + batch + '<div class="onhub-scroll"><div class="onhub-mlist" id="onHubList">'
          + (mrows || '<div class="onhub-empty"><p>没有匹配的源。</p></div>') + '</div></div>';
      }

      var cards = list.length ? list.map(function (s, i) {
        var meta = O.metaForSource(s);
        var isCur = s.key === O.S.cur, isDef = s.key === defKey;
        var cls = 'storecard onhub-card' + (isCur ? ' on' : '') + (i === st.focusIdx ? ' focus' : '');
        return '<div class="' + cls + '" data-k="' + O.esc0(s.key) + '" role="button" tabindex="0"'
          + (isCur ? ' aria-current="true"' : '') + '>'
          + '<div class="onhub-ctop">'
          + '<b class="onhub-cname">' + O.esc0(s.name) + '</b>'
          + '<div class="onhub-cacts">'
          + '<button class="onhub-ico' + (isDef ? ' on' : '') + '" type="button" data-def="' + O.esc0(s.key) + '"'
          + ' title="' + (isDef ? '默认源' : '设为默认源') + '" aria-label="设为默认源"'
          + ' aria-pressed="' + (isDef ? 'true' : 'false') + '">' + svgIcon('star') + '</button>'
          + '<button class="onhub-ico" type="button" data-set-k="' + O.esc0(s.key) + '"'
          + ' title="该源的账号与设置" aria-label="账号与设置">' + svgIcon('gear') + '</button>'
          + '</div></div>'
          + (meta.desc ? '<p class="onhub-desc">' + O.esc0(meta.desc) + '</p>' : '')
          + '<div class="onhub-cmeta">'
          + '<span>' + O.esc0(meta.catLabel) + (s.version ? (' · v' + O.esc0(s.version)) : '') + '</span>'
          + probeBadgeHtml(s.key, meta.cat)
          + '</div></div>';
      }).join('') : '<div class="onhub-empty"><b>没找到匹配的源</b><p>试试别的关键词，或切到「源库」安装更多。</p></div>';

      return top + installedCatChipsHtml()
        + '<div class="onhub-scroll"><div class="onhub-grid" id="onHubList">' + cards + '</div></div>';
    }

    function storeHtml() {
      if (st.repo) {
        var rItems = st.repo.items || [], rq = st.repoQ.trim().toLowerCase();
        var rShown = rq ? rItems.filter(function (it) {
          return (it.name || '').toLowerCase().indexOf(rq) >= 0
            || (it.key || '').toLowerCase().indexOf(rq) >= 0
            || (it.description || '').toLowerCase().indexOf(rq) >= 0;
        }) : rItems;
        return '<div class="onhub-tools"><button class="ghost small" type="button" id="onRepoBack">← 返回源库</button>'
          + '<div class="rtsearch onhub-search">' + svgIcon('search')
          + '<input id="onRepoQ" type="search" placeholder="筛选仓库中的 ' + rItems.length + ' 个源…"'
          + ' value="' + O.esc0(st.repoQ) + '" autocomplete="off"></div></div>'
          + '<div class="onhub-scroll"><div class="onhub-grid">' + rShown.map(function (it) {
            var has = O.S.sources.some(function (s) { return s.key === it.key; });
            var busy = !!st.installing[it.url];
            return '<div class="storecard onhub-card static">'
              + '<div class="onhub-ctop"><b class="onhub-cname">' + O.esc0(it.name) + '</b>'
              + (has ? '<span class="onhub-done">已装</span>'
                : '<button class="ghost small" type="button" data-rinst="' + O.esc0(it.url) + '"' + (busy ? ' disabled' : '') + '>'
                  + (busy ? '安装中…' : '安装') + '</button>') + '</div>'
              + (it.description ? '<p class="onhub-desc">' + O.esc0(it.description) + '</p>' : '')
              + '<div class="onhub-cmeta"><span>' + (it.version ? ('v' + O.esc0(it.version)) : '社区源') + '</span></div></div>';
          }).join('') + '</div></div>';
      }

      var cats = ['rec', 'all', 'main', 'official', 'selfhost', 'nsfw'];
      var items = st.seedItems || [], q = st.seedQ.trim().toLowerCase();
      var shown = items.filter(function (it) {
        var meta = O.metaForSource(it);
        if (st.seedCat === 'rec' && !meta.rec) return false;
        if (st.seedCat !== 'rec' && st.seedCat !== 'all' && meta.cat !== st.seedCat) return false;
        if (!q) return true;
        return (it.name || '').toLowerCase().indexOf(q) >= 0
          || (it.key || '').toLowerCase().indexOf(q) >= 0
          || (meta.desc || '').toLowerCase().indexOf(q) >= 0;
      });
      var recMissing = O.RECOMMENDED_KEYS.filter(function (k) {
        return !O.S.sources.some(function (s) { return s.key === k; });
      });
      var anyMissing = items.some(function (it) { return !it.installed; });
      var head = '<p class="onhub-note">内置源库随软件自带，离线也能安装；下方可从社区仓库拉取更多源。</p>'
        + '<div class="onhub-tools">'
        + '<div class="rtsearch onhub-search">' + svgIcon('search')
        + '<input id="onSeedQ" type="search" placeholder="筛选内置源…" value="' + O.esc0(st.seedQ) + '" autocomplete="off"></div>'
        + (recMissing.length
          ? '<button class="primary small" type="button" id="onSeedRecBtn">启用常用 (' + recMissing.length + ')</button>'
          : '<button class="ghost small" type="button" id="onSeedRecBtn" disabled>常用已装</button>')
        + (anyMissing
          ? '<button class="ghost small" type="button" id="onSeedAllBtn"' + (st.installing.all ? ' disabled' : '') + '>'
            + (st.installing.all ? '安装中…' : '装全部') + '</button>' : '')
        + '</div>'
        + '<div class="onhub-cats">' + cats.map(function (c) {
          return '<button class="afwchip' + (st.seedCat === c ? ' on' : '') + '" type="button" data-scat="' + c + '">'
            + O.esc0(O.catLabel(c)) + '</button>';
        }).join('') + '</div>';

      var seedBody = '';
      if (st.seedBusy && !items.length) seedBody = '<div class="onhub-empty"><em>正在读取内置源库…</em></div>';
      else if (st.seedErr) seedBody = '<div class="onhub-empty"><b>读取失败</b><p>' + O.esc0(st.seedErr) + '</p></div>';
      else if (!shown.length) seedBody = '<div class="onhub-empty"><p>这个分类下没有匹配的源。</p></div>';
      else {
        seedBody = '<div class="onhub-grid">' + shown.map(function (it) {
          var meta = O.metaForSource(it), busy = !!st.installing[it.key];
          var act = it.updatable
            ? '<button class="primary small" type="button" data-sinst="' + O.esc0(it.key) + '"' + (busy ? ' disabled' : '') + '>'
              + (busy ? '更新中…' : '更新') + '</button>'
            : (it.installed ? '<span class="onhub-done">已装</span>'
              : '<button class="ghost small" type="button" data-sinst="' + O.esc0(it.key) + '"' + (busy ? ' disabled' : '') + '>'
                + (busy ? '安装中…' : '安装') + '</button>');
          return '<div class="storecard onhub-card static">'
            + '<div class="onhub-ctop"><b class="onhub-cname">' + O.esc0(it.name) + '</b>' + act + '</div>'
            + (meta.desc ? '<p class="onhub-desc">' + O.esc0(meta.desc) + '</p>' : '')
            + '<div class="onhub-cmeta"><span>' + O.esc0(meta.catLabel)
            + (it.version ? (' · v' + O.esc0(it.version)) : '') + '</span></div></div>';
        }).join('') + '</div>';
      }

      var allRepos = O.PRESET_REPOS.slice();
      (O.S.repos || []).forEach(function (r) {
        if (r && r.url && !allRepos.some(function (x) { return x.url === r.url; })) {
          allRepos.push({ name: '已保存仓库', desc: r.url, url: r.url });
        }
      });
      var repoSec = '<div class="shelfcap onhub-sep"><b>社区仓库</b><i></i></div>'
        + (st.repoErr ? '<p class="on-tip onhub-err">' + O.esc0(st.repoErr) + '</p>' : '')
        + '<div class="onhub-grid">' + allRepos.map(function (rp) {
          return '<div class="storecard onhub-card static">'
            + '<div class="onhub-ctop"><b class="onhub-cname">' + O.esc0(rp.name) + '</b>'
            + '<button class="ghost small" type="button" data-rpull="' + O.esc0(rp.url) + '"'
            + (st.repoBusy ? ' disabled' : '') + '>' + (st.repoBusy ? '拉取中…' : '浏览源') + '</button></div>'
            + '<p class="onhub-desc">' + O.esc0(rp.desc || rp.url) + '</p></div>';
        }).join('') + '</div>';

      return head + '<div class="onhub-scroll">' + seedBody + repoSec + '</div>';
    }

    function importHtml() {
      return '<p class="onhub-note">粘贴 <b>index.json</b> 源仓库地址或单个 <b>.js</b> 脚本地址，或直接导入本地脚本文件。</p>'
        + '<div class="onhub-imp"><label class="onfield"><b>仓库 index.json 或单个 .js 地址</b>'
        + '<input class="onhub-input" id="onImpUrl" type="url" inputmode="url"'
        + ' placeholder="https://…/index.json 或 https://…/source.js"'
        + ' value="' + O.esc0(st.impUrl) + '" autocomplete="off" spellcheck="false"></label>'
        + '<div class="onhub-acts">'
        + '<button class="primary small" type="button" id="onImpGo"' + (st.impBusy ? ' disabled' : '') + '>导入链接</button>'
        + '<label class="ghost small onhub-file">选择本地 .js 文件'
        + '<input type="file" id="onImpFile" accept=".js,.txt,application/javascript" hidden></label></div>'
        + (st.impErr ? '<p class="on-tip onhub-err">' + O.esc0(st.impErr) + '</p>' : '')
        + '<p class="onhub-hint">兼容 VeneraNext（ComicSource）规范，可在 GitHub 搜索 <code>venera-configs</code> 获取社区源。</p></div>';
    }

    /* 外壳（.modalbox / .mhead / .onhub-seg / 关闭键）只在打开时建一次，之后 paint() 只换
       #onHubBody 内容并原地更新页签选中态 —— 弹层外框尺寸恒定，.seg-thumb 也能滑动。 */
    var bodyEl = null;
    var pendingAnim = null;
    var TAB_ORDER = { installed: 0, store: 1, import: 2 };

    function ensureShell() {
      if (bodyEl) return;
      wrap.innerHTML = '<div class="modalbox onhub-box">'
        + '<div class="mhead onhub-head"><b>在线源</b>'
        + '<div class="seg onhub-seg" role="tablist">'
        + '<span class="seg-thumb" aria-hidden="true"></span>'
        + '<button type="button" data-tab="installed">已装<em>' + O.S.sources.length + '</em></button>'
        + '<button type="button" data-tab="store">源库</button>'
        + '<button type="button" data-tab="import">导入</button>'
        + '</div>'
        + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="关闭">' + CLOSE_SVG + '</button></div>'
        + '<div class="mbody onhub-body" id="onHubBody"></div></div>';
      bodyEl = wrap.querySelector('#onHubBody');
    }

    function paint() {
      ensureShell();
      destroySortable();
      /* 先取走本次过场意图：storeHtml() 首次会同步触发 loadSeed→paint 递归，
         动画必须落在最终那次绘制上，不能被内层调用提前消费掉。 */
      var anim = pendingAnim;
      pendingAnim = null;
      var bodyHtml = '';
      if (st.tab === 'installed') bodyHtml = installedHtml();
      else if (st.tab === 'store') {
        if (!st.seedItems && !st.seedBusy && !st.seedErr) loadSeed(false);
        bodyHtml = storeHtml();
      } else bodyHtml = importHtml();
      bodyEl.innerHTML = bodyHtml;
      var seg = wrap.querySelector('.onhub-seg');
      if (seg) {
        seg.querySelectorAll('[data-tab]').forEach(function (b) {
          b.classList.toggle('on', b.getAttribute('data-tab') === st.tab);
        });
        var em = seg.querySelector('[data-tab="installed"] em');
        if (em) em.textContent = String(O.S.sources.length);
      }
      scrollHost = wrap.querySelector('.onhub-scroll') || bodyEl;
      wire();
      if (window.SEG && window.SEG.syncIn) window.SEG.syncIn(wrap);
      else if (typeof O.syncSegs === 'function') O.syncSegs(wrap);
      if (anim && window.ANIM && ANIM.paneIn) ANIM.paneIn(bodyEl, anim);
    }

    function refocusSearch(sel, setter) {
      var el = wrap.querySelector(sel);
      if (!el) return;
      var p = el.selectionStart;
      setter(el.value);
      paint();
      var next = wrap.querySelector(sel);
      if (next) { next.focus(); try { next.setSelectionRange(p, p); } catch (e) {} }
    }

    function wire() {
      var no = wrap.querySelector('[data-v="no"]');
      if (no) no.onclick = close;
      wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
      wrap.querySelectorAll('[data-tab]').forEach(function (b) {
        b.onclick = function () {
          var next = b.getAttribute('data-tab');
          if (next === st.tab) return;
          var from = TAB_ORDER[st.tab] == null ? 0 : TAB_ORDER[st.tab];
          var to = TAB_ORDER[next] == null ? 0 : TAB_ORDER[next];
          pendingAnim = { axis: 'x', dir: to >= from ? 1 : -1, dist: 8, ms: 170, from: .3 };
          st.tab = next;
          st.manage = false; st.focusIdx = -1;
          paint();
        };
      });
      var goTab = wrap.querySelector('[data-go-tab]');
      if (goTab) goTab.onclick = function () {
        pendingAnim = { axis: 'x', dir: 1, dist: 8, ms: 170, from: .3 };
        st.tab = goTab.getAttribute('data-go-tab') || 'store';
        paint();
      };

      var qInp = wrap.querySelector('#onHubQ');
      if (qInp) {
        qInp.oninput = function () { refocusSearch('#onHubQ', function (v) { st.q = v; st.focusIdx = -1; }); };
        qInp.onkeydown = function (e) {
          if (e.isComposing) return;
          var list = filteredInstalled();
          if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); st.focusIdx = (st.focusIdx + 1) % list.length; paintFocus(); }
          else if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); st.focusIdx = st.focusIdx <= 0 ? list.length - 1 : st.focusIdx - 1; paintFocus(); }
          else if (e.key === 'Enter' && list.length && !st.manage) {
            e.preventDefault();
            var pick = list[st.focusIdx >= 0 ? st.focusIdx : 0];
            if (pick) { close(); if (pick.key !== O.S.cur) O.pickSource(pick.key); }
          }
        };
        if (!isMobileBody() && !st.q && !st.manage) {
          setTimeout(function () { if (wrap.parentNode && document.activeElement !== qInp) qInp.focus(); }, 20);
        }
      }

      var prBtn = wrap.querySelector('#onHubProbe');
      if (prBtn) prBtn.onclick = runProbe;
      var mgBtn = wrap.querySelector('#onHubManage');
      if (mgBtn) mgBtn.onclick = function () {
        st.manage = !st.manage; st.del = {};
        pendingAnim = { axis: 'y', dir: st.manage ? 1 : -1, dist: 6, ms: 160, from: .3 };
        paint();
      };
      wrap.querySelectorAll('[data-icat]').forEach(function (b) {
        b.onclick = function () { st.cat = b.getAttribute('data-icat'); st.focusIdx = -1; paint(); };
      });
      var selAll = wrap.querySelector('#onSelAll');
      if (selAll) selAll.onclick = function () { O.S.sources.forEach(function (s) { st.del[s.key] = true; }); paint(); };
      var selNone = wrap.querySelector('#onSelNone');
      if (selNone) selNone.onclick = function () { st.del = {}; paint(); };
      var delGo = wrap.querySelector('#onDelGo');
      if (delGo) delGo.onclick = function () {
        var keys = Object.keys(st.del).filter(function (k) { return st.del[k]; });
        if (!keys.length) return;
        appConfirm('确定删除选中的 ' + keys.length + ' 个源？\n删除后仍可在「源库」随时重新安装。', {
          title: '删除在线源', okText: '确认删除', danger: true
        }).then(function (ok) {
          if (!ok) return;
          post('/api/online/remove_many', { keys: keys }).then(function (r) {
            if (!r || r.ok === false) { toast((r && r.error) || '删除失败', 3200); return; }
            changedSources = true; st.del = {};
            O.refresh().then(function () {
              if (O.S.cur && !O.S.sources.some(function (x) { return x.key === O.S.cur; })) {
                O.S.cur = O.S.sources[0] ? O.S.sources[0].key : null;
                O.S.inst = null; O.S.view = null; O.S.cache = {};
              }
              toast('已删除 ' + (r.removed || 0) + ' 个源', 2600);
              paint();
              if (O.S.cur && !O.S.view) O.loadInst(O.S.cur).then(function () { O.loadExplore(true); });
            });
          }).catch(function (e) { toast('删除失败：' + e.message, 3200); });
        });
      };

      wrap.querySelectorAll('[data-ck]').forEach(function (cb) {
        cb.onclick = function (ev) {
          ev.stopPropagation();
          st.del[cb.getAttribute('data-ck')] = cb.checked;
          var n = Object.keys(st.del).filter(function (k) { return st.del[k]; }).length;
          var db = wrap.querySelector('#onDelGo');
          if (db) { db.disabled = !n; db.textContent = n ? ('删除选中 ' + n) : '删除选中'; }
        };
      });
      wrap.querySelectorAll('[data-def]').forEach(function (b) {
        b.onclick = function (ev) {
          ev.stopPropagation();
          var k = b.getAttribute('data-def');
          O.uiSave({ def: k }); toast('默认源已设为：' + nameOf(k), 2400); paint();
        };
      });
      wrap.querySelectorAll('[data-set-k]').forEach(function (b) {
        b.onclick = function (ev) { ev.stopPropagation(); var k = b.getAttribute('data-set-k'); close(); O.sourceMenu(k); };
      });
      wrap.querySelectorAll('.onhub-card[data-k]').forEach(function (card) {
        var choose = function () {
          if (st.manage || Date.now() - dragEndAt < 250) return;
          var k = card.getAttribute('data-k');
          close();
          if (k !== O.S.cur) O.pickSource(k);
        };
        card.onclick = choose;
        card.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } };
      });

      if (st.tab === 'installed' && st.manage && window.Sortable) {
        var listEl = wrap.querySelector('#onHubList');
        if (listEl) {
          sortable = window.Sortable.create(listEl, {
            animation: 140, handle: '.onhub-grip', draggable: '.onhub-mrow[data-k]',
            ghostClass: 'onhub-ghost', forceFallback: true, fallbackClass: 'onhub-drag',
            fallbackOnBody: true, scroll: false,
            onStart: function (evt) {
              dragEndAt = Date.now();
              dragY = evt && typeof evt.clientY === 'number' ? evt.clientY : null;
              if (!rafScroll) rafScroll = requestAnimationFrame(autoScrollTick);
            },
            onMove: function (evt) { if (evt && typeof evt.clientY === 'number') dragY = evt.clientY; },
            onEnd: function () {
              dragEndAt = Date.now(); stopAutoScroll();
              var order = Array.prototype.map.call(
                listEl.querySelectorAll('.onhub-mrow[data-k]'),
                function (el) { return el.getAttribute('data-k'); }
              );
              O.uiSave({ order: order });
              O.S.sources = O.uiOrdered(O.S.sources);
            }
          });
        }
      }

      var sq = wrap.querySelector('#onSeedQ');
      if (sq) sq.oninput = function () { refocusSearch('#onSeedQ', function (v) { st.seedQ = v; }); };
      wrap.querySelectorAll('[data-scat]').forEach(function (b) { b.onclick = function () { st.seedCat = b.getAttribute('data-scat'); paint(); }; });
      var recBtn = wrap.querySelector('#onSeedRecBtn');
      if (recBtn) recBtn.onclick = function () { installSeedKeys(O.RECOMMENDED_KEYS, false); };
      var allBtn = wrap.querySelector('#onSeedAllBtn');
      if (allBtn) allBtn.onclick = function () { installSeedKeys([], true); };
      wrap.querySelectorAll('[data-sinst]').forEach(function (b) { b.onclick = function () { installSeedKeys([b.getAttribute('data-sinst')], false); }; });

      var rBack = wrap.querySelector('#onRepoBack');
      if (rBack) rBack.onclick = function () {
        st.repo = null; st.repoQ = '';
        pendingAnim = { axis: 'x', dir: -1, dist: 8, ms: 170, from: .3 };
        paint();
      };
      var rq = wrap.querySelector('#onRepoQ');
      if (rq) rq.oninput = function () { refocusSearch('#onRepoQ', function (v) { st.repoQ = v; }); };
      wrap.querySelectorAll('[data-rpull]').forEach(function (b) { b.onclick = function () { loadRepo(b.getAttribute('data-rpull')); }; });
      wrap.querySelectorAll('[data-rinst]').forEach(function (b) {
        b.onclick = function () { var u = b.getAttribute('data-rinst'); installSingle({ url: u }, u); };
      });

      var impInp = wrap.querySelector('#onImpUrl');
      if (impInp) {
        impInp.oninput = function () { st.impUrl = impInp.value; };
        impInp.onkeydown = function (e) {
          if (e.key !== 'Enter' || e.isComposing) return;
          var u = impInp.value.trim();
          if (!u) { st.impErr = '先粘贴一个地址'; paint(); return; }
          installSingle({ url: u }, 'url');
        };
      }
      var impGo = wrap.querySelector('#onImpGo');
      if (impGo) impGo.onclick = function () {
        var u = (st.impUrl || '').trim();
        if (!u) { st.impErr = '先粘贴一个地址'; paint(); return; }
        installSingle({ url: u }, 'url');
      };
      var impFile = wrap.querySelector('#onImpFile');
      if (impFile) impFile.onchange = function () {
        var f = impFile.files && impFile.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { installSingle({ text: String(reader.result || '') }, 'file'); };
        reader.onerror = function () { st.impErr = '文件读取失败'; paint(); };
        reader.readAsText(f, 'utf-8');
      };
    }

    function paintFocus() {
      wrap.querySelectorAll('.onhub-card[data-k]').forEach(function (r, idx) {
        var on = idx === st.focusIdx;
        r.classList.toggle('focus', on);
        if (on && typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'nearest' });
      });
    }

    paint();
  }

  function pickSourceModal() { openSourceHub('installed'); }
  function showAdd(sub) { openSourceHub(sub === 'import' ? 'import' : 'store', sub); }

  return { openSourceHub: openSourceHub, pickSourceModal: pickSourceModal, showAdd: showAdd };
};
