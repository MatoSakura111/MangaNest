/** 在线源子模块：picker-tabs.js — 源管理弹层外壳与「已装 / 源库 / 导入」页签 HTML 渲染。 */
window.MHONLINE_PICKER_TABS = function (O) {
  'use strict';

  function staticCard(name, act, desc, meta) {
    return '<div class="storecard onhub-card static">'
      + '<div class="onhub-ctop"><b class="onhub-cname">' + O.esc0(name) + '</b>' + act + '</div>'
      + (desc ? '<p class="onhub-desc">' + O.esc0(desc) + '</p>' : '')
      + (meta != null ? '<div class="onhub-cmeta"><span>' + meta + '</span></div>' : '') + '</div>';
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
      return '<span class="onhub-ping ' + cls + '" title="状态 ' + O.esc0(p.status || 200)
        + (p.via ? (' · ' + O.esc0(p.via)) : '') + '"><i></i>' + ms + 'ms</span>';
    }
    if (p.reason === 'login') return '<span class="onhub-ping slow" title="需要登录账号"><i></i>需登录</span>';
    if (p.reason === 'cf' || p.reason === 'deny') return '<span class="onhub-ping slow" title="源站限制或人机验证"><i></i>受限</span>';
    if (p.reason === 'limit') return '<span class="onhub-ping slow" title="触发源站限流"><i></i>限流</span>';
    return '<span class="onhub-ping down" title="' + O.esc0(p.error || '当前网络无法连通') + '"><i></i>不可达</span>';
  }

  function shellHtml(sourceCount) {
    return '<div class="modalbox onhub-box">'
      + '<div class="mhead onhub-head"><b>在线源</b>'
      + '<div class="seg onhub-seg" role="tablist">'
      + '<span class="seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" data-tab="installed">已装<em>' + sourceCount + '</em></button>'
      + '<button type="button" data-tab="store">源库</button>'
      + '<button type="button" data-tab="import">导入</button>'
      + '</div>'
      + '<button class="iconbtn mclose" type="button" data-v="no" title="关闭（Esc）" aria-label="关闭">'
      + (window.ICON && typeof window.ICON.svg === 'function' ? window.ICON.svg('close', 16) : '') + '</button></div>'
      + '<div class="mbody onhub-body" id="onHubBody"></div></div>';
  }

  function filteredInstalled(st) {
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

  function installedCatChipsHtml(st) {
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

  function installedHtml(st) {
    var list = filteredInstalled(st);
    var defKey = (O.uiRow && O.uiRow.def) || '';
    var selCount = Object.keys(st.del).filter(function (k) { return st.del[k]; }).length;
    if (!O.S.sources.length) {
      return window.MHUI.empty({
        icon: 'folder',
        compact: true,
        title: '还没有已装源',
        desc: '切到上方「源库」，一键启用内置推荐源即可开始浏览。',
        action: { label: '浏览内置源库', cls: 'primary small', attrs: 'data-go-tab="store"' }
      });
    }
    var top = '<div class="onhub-tools">'
      + '<div class="rtsearch onhub-search">' + O.iconSvg('search')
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
          + '<span class="onhub-grip" title="按住拖动排序">' + O.iconSvg('grip') + '</span>'
          + '<div class="onhub-info"><div class="onhub-line"><b>' + O.esc0(s.name) + '</b>'
          + '<span class="onhub-ver">' + O.esc0(meta.catLabel) + (s.version ? (' · v' + O.esc0(s.version)) : '') + '</span></div>'
          + (meta.desc ? '<p class="onhub-desc">' + O.esc0(meta.desc) + '</p>' : '') + '</div>'
          + '<label class="onhub-ck" title="勾选以删除"><input type="checkbox" data-ck="' + O.esc0(s.key) + '"'
          + (st.del[s.key] ? ' checked' : '') + '></label></div>';
      }).join('');
      return top + batch + '<div class="onhub-scroll"><div class="onhub-mlist" id="onHubList">'
        + (mrows || window.MHUI.empty({ icon: 'funnel', compact: true, title: '没有匹配的源。' }))
        + '</div></div>';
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
        + ' aria-pressed="' + (isDef ? 'true' : 'false') + '">' + O.iconSvg('star') + '</button>'
        + '<button class="onhub-ico" type="button" data-set-k="' + O.esc0(s.key) + '"'
        + ' title="该源的账号与设置" aria-label="账号与设置">' + O.iconSvg('gear') + '</button>'
        + '</div></div>'
        + (meta.desc ? '<p class="onhub-desc">' + O.esc0(meta.desc) + '</p>' : '')
        + '<div class="onhub-cmeta">'
        + '<span>' + O.esc0(meta.catLabel) + (s.version ? (' · v' + O.esc0(s.version)) : '') + '</span>'
        + probeBadgeHtml(s.key, meta.cat)
        + '</div></div>';
    }).join('') : window.MHUI.empty({
      icon: 'funnel',
      compact: true,
      title: '没找到匹配的源',
      desc: '试试别的关键词，或切到「源库」安装更多。'
    });

    return top + installedCatChipsHtml(st)
      + '<div class="onhub-scroll"><div class="onhub-grid" id="onHubList">' + cards + '</div></div>';
  }

  function storeHtml(st) {
    if (st.repo) {
      var rItems = st.repo.items || [], rq = st.repoQ.trim().toLowerCase();
      var rShown = rq ? rItems.filter(function (it) {
        return (it.name || '').toLowerCase().indexOf(rq) >= 0
          || (it.key || '').toLowerCase().indexOf(rq) >= 0
          || (it.description || '').toLowerCase().indexOf(rq) >= 0;
      }) : rItems;
      return '<div class="onhub-tools"><button class="ghost small" type="button" id="onRepoBack">' + (window.ICON ? ICON.svg('back', 16) : '') + ' 返回源库</button>'
        + '<div class="rtsearch onhub-search">' + O.iconSvg('search')
        + '<input id="onRepoQ" type="search" placeholder="筛选仓库中的 ' + rItems.length + ' 个源…"'
        + ' value="' + O.esc0(st.repoQ) + '" autocomplete="off"></div></div>'
        + '<div class="onhub-scroll"><div class="onhub-grid">' + rShown.map(function (it) {
          var has = O.S.sources.some(function (s) { return s.key === it.key; });
          var busy = !!st.installing[it.url];
          var act = has ? '<span class="onhub-done">已装</span>'
            : '<button class="ghost small" type="button" data-rinst="' + O.esc0(it.url) + '"' + (busy ? ' disabled' : '') + '>'
              + (busy ? '安装中…' : '安装') + '</button>';
          return staticCard(it.name, act, it.description, it.version ? ('v' + O.esc0(it.version)) : '社区源');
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
      + '<div class="rtsearch onhub-search">' + O.iconSvg('search')
      + '<input id="onSeedQ" type="search" placeholder="筛选内置源…" value="' + O.esc0(st.seedQ) + '" autocomplete="off"></div>'
      + (recMissing.length
        ? '<button class="primary small" type="button" id="onSeedRecBtn">启用常用 (' + recMissing.length + ')</button>'
        : '<button class="ghost small" type="button" id="onSeedRecBtn" disabled>常用已装</button>')
      + (anyMissing
        ? '<button class="ghost small" type="button" id="onSeedAllBtn"' + (st.installing.all ? ' disabled' : '') + '>'
          + (st.installing.all ? '安装中…' : '全部安装') + '</button>' : '')
      + '</div>'
      + '<div class="onhub-cats">' + cats.map(function (c) {
        return '<button class="afwchip' + (st.seedCat === c ? ' on' : '') + '" type="button" data-scat="' + c + '">'
          + O.esc0(O.catLabel(c)) + '</button>';
      }).join('') + '</div>';

    var seedBody = '';
    if (st.seedBusy && !items.length) seedBody = window.MHUI.loading('正在读取内置源库…');
    else if (st.seedErr) seedBody = window.MHUI.empty({
      state: 'error',
      compact: true,
      icon: 'info',
      title: '读取失败',
      desc: st.seedErr
    });
    else if (!shown.length) seedBody = window.MHUI.empty({
      icon: 'funnel',
      compact: true,
      title: '这个分类下没有匹配的源。'
    });
    else {
      seedBody = '<div class="onhub-grid">' + shown.map(function (it) {
        var meta = O.metaForSource(it), busy = !!st.installing[it.key];
        var act = it.updatable
          ? '<button class="primary small" type="button" data-sinst="' + O.esc0(it.key) + '"' + (busy ? ' disabled' : '') + '>'
            + (busy ? '更新中…' : '更新') + '</button>'
          : (it.installed ? '<span class="onhub-done">已装</span>'
            : '<button class="ghost small" type="button" data-sinst="' + O.esc0(it.key) + '"' + (busy ? ' disabled' : '') + '>'
              + (busy ? '安装中…' : '安装') + '</button>');
        return staticCard(it.name, act, meta.desc,
          O.esc0(meta.catLabel) + (it.version ? (' · v' + O.esc0(it.version)) : ''));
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
        var act = '<button class="ghost small" type="button" data-rpull="' + O.esc0(rp.url) + '"'
          + (st.repoBusy ? ' disabled' : '') + '>' + (st.repoBusy ? '拉取中…' : '浏览源') + '</button>';
        return staticCard(rp.name, act, rp.desc || rp.url, null);
      }).join('') + '</div>';

    return head + '<div class="onhub-scroll">' + seedBody + repoSec + '</div>';
  }

  function importHtml(st) {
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
      + '<p class="onhub-hint">安全提示：在线源是第三方 JavaScript 脚本，安装即授予其经宿主代发网络请求与保存源内账号数据的权限；脚本在隔离沙箱内运行且不能直连本机接口。请只安装可信来源的脚本。</p>'
      + '<p class="onhub-hint">兼容 VeneraNext（ComicSource）规范，可在 GitHub 搜索 <code>venera-configs</code> 获取社区源。</p></div>';
  }

  return {
    shellHtml: shellHtml,
    filteredInstalled: filteredInstalled,
    installedHtml: installedHtml,
    storeHtml: storeHtml,
    importHtml: importHtml
  };
};
