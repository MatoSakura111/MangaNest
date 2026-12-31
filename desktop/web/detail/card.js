/** 详情子模块：card.js（从 anime-detail.js 拆分）：卡片 DOM 骨架、站外链接/标签、卡保留与删本地。 */
window.MHANIME_DETAIL_CARD = function (D) {
  'use strict';
  var ctx = D.ctx, esc = D.esc, post = D.post, toast = D.toast,
      scoreBadge = D.scoreBadge, dayStr = D.dayStr, SITES = D.SITES,
      openSite = D.openSite, pendLine = D.pendLine, load = D.load,
      removeLocalAnime = D.removeLocalAnime;
  var onsrcSrcLabel = D.onsrcSrcLabel || function () { return '在线'; };

  /* 左页头部「默认进入时左页是否展开」开关图标：拨动开关（16px、1.75 描边）。 */
  var PEEK_ICON = '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none"'
    + ' stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"'
    + ' aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5"/>'
    + '<circle class="pd-tog-knob" cx="7.5" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>';

  function onlineSrcName(s) {
    var n = onsrcSrcLabel((s && s.source) || '');
    return (n && n !== '在线') ? n : '在线源';
  }

  /* 只把真正活动下载中的任务显示成「正在下载」：已完成 / 近满 / 挂起 / 排队 /
     停住 / 出错都不算（librqbit 重启自动恢复的旧冗余任务常卡在 paused）。
     seeding 因 done 已先排除；initializing / live 算活动。与 detail/fill.js 同口径。 */
  function isActiveDl(t) {
    if (!t) return false;
    if (t.done === true) return false;
    if ((Number(t.progress) || 0) >= 0.999) return false;
    var st = String(t.state || '').toLowerCase();
    if (st === 'error' || st === 'stopped') return false;
    if (st.indexOf('paused') === 0) return false;
    if (st === 'queued' || st === 'stalled') return false;
    return true;
  }
  /* 本地是否已齐：放送数据优先，没有就按本地无缺集判。齐了就不再渲染「正在下载」。 */
  function localComplete(s, haveEps, missing) {
    var localN = haveEps.length;
    if (localN <= 0) return false;
    var aired = Math.max(0, Number(s && s.bgmAired) || 0);
    var epTotal = Math.max(0, Number(s && s.bgmEps) || 0);
    if (aired > 0) return localN >= aired;
    if (epTotal > 0 && s && s.bgmFinished) return localN >= epTotal;
    var count = Math.max(0, Number(s && s.count) || 0);
    return (!missing || missing.length === 0) && count > 0 && localN >= count;
  }

  /** 详情卡片 DOM（K = { s, stacked, inLib }）；返回主文件还要用的值。 */
  function build(K) {
    var s = K.s, stacked = K.stacked, inLib = K.inLib;
    var first = (s.eps && s.eps[0]) ? s.eps[0].path : '';
 /*：只在线上看的那张卡没有本地视频可抽帧，封面用源站那张 */
    var covSrc = first
      ? ('/api/anime/cover?dir=' + encodeURIComponent(s.dir)
         + '&path=' + encodeURIComponent(first) + '&w=480')
      : (s.online && s.cover
        ? mhAnimeCoverSrc(s.cover, 480) : '');
    var cov = covSrc
      ? '<img class="cvimg" src="' + covSrc + '" alt=""'
        + ' onload="this.classList.add(\'ok\');this.parentElement&&this.parentElement.classList.add(\'ok\')"'
        + ' onerror="aniCoverRetry(this)">'
      : '';
    var ph = '';   /* 没封面就露 .andetcov 的灰底，不摆番名首字 */
    var covFoot = scoreBadge(s)
      ? '<span class="anicovfoot">' + scoreBadge(s) + '</span>' : '';
    var watchInfo = ctx.seriesWatchInfo ? ctx.seriesWatchInfo(s) : null;
    var seenSummary = watchInfo
      ? watchInfo.summary
      : (s.online ? (s.seenLabel ? ('看到 ' + s.seenLabel) : '还没播过') : '还没播过');
    var haveEps = (s.eps || []).map(function (x) { return x && x.e; })
      .filter(function (n) { return Number.isInteger(n) && n > 0; })
      .filter(function (n, i, a) { return a.indexOf(n) === i; })
      .sort(function (a, b) { return a - b; });
    var maxEp = Math.max.apply(null, haveEps.concat([0]));
    var missing = [];
    for (var _e = 1; _e <= maxEp; _e++) if (haveEps.indexOf(_e) < 0) missing.push(_e);
    var rows = [

      ['体积', s.online ? '还没下载' : fmtBytes(s.bytes), 'data-bytes-fact="1"'],
      ['来源标记', s.online ? onlineSrcName(s)
        : (s.tag || '（没认出来，按番名分组）')],
      ['目录', s.dir],
      ['最近更新', s.online ? '以源站为准' : dayStr(s.latest)],
      ['看过', seenSummary, 'data-seen-fact="1"'],
    ];
    var dl = rows.map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd' + (r[2] ? (' ' + r[2]) : '') + '>' + esc(r[1]) + '</dd>';
    }).join('');

    var siteBtns = SITES.map(function (x) {
      return '<button class="ghost small" type="button" data-site="' + x.key + '">'
        + x.label + '</button>';
    }).join('');

    var pend = s.pending || null;
    var pendShow = !!(pend && isActiveDl(pend) && !localComplete(s, haveEps, missing));
    var pendHash = pend ? esc(String(pend.hash || '')) : '';
    var pendHtml = pendShow
      ? '<div class="andepending" data-pendrow="1" data-hash="' + pendHash + '">'
        + '<b>正在下载</b><span>' + esc(pendLine(pend)) + '</span>'
        + '<span class="sp"></span>'
        + '<button class="ghost small" type="button" data-a="research">换源</button>'
        + '<button class="ghost small" type="button" data-a="dlcancel" data-hash="'
        + pendHash + '">取消</button>'
        + '</div>'
      : '';
    var wrap = document.createElement('div');
    /* 拍板试 C：详情页是「左栏封面 + 事实表 / 右栏页签 + 内容」的双栏。
       播放器打开时卡片停靠成左侧抽屉（见 css/14b-detail-d.css 的 pd-split 段）。
       DOM 一次建好，播放器只切 class，不重排 —— 否则播放中重排会把 eplist 的
       选中态、在线看 host 全部抖掉。 */
    wrap.className = 'modal anidetail dl-c page';
    wrap.innerHTML = '<div class="modalbox">'
      + '<div class="mbody">'
      + '<div class="dlleft">'
      + '<div class="andet">'
      + '<div class="andetcov">' + ph + cov + covFoot + '</div>'
      /* ★ 「把搜索这套 ui 前端完美搬到卡的页面中」——
         左栏和搜索页一致：海报下面是源徽标 + 事实表。
         剧集页签用本地的（体积 / 来源标记 / 目录 / 最近更新 / 看过），
         在线看页签换成源站的（集数 / 线路 / 年份 / 类型 / 状态），
         由 anime-onsrc.js 的 onsrcHoist 把节点搬进 data-slot-*。 */
      + '<div class="cardside">'
      /* 停靠抽屉里标题行右侧就是「默认进入左页开关」，不再单开 mhead 分隔行。 */
      + '<div class="pd-hero-row">'
      + '<b class="pd-hero-title" title="' + esc(s.name) + '">' + esc(s.name) + '</b>'
      + '<button class="ghost small iconbtn pd-peek-tog" type="button" data-a="peektog" title="默认进入左页开关" aria-label="默认进入左页开关" aria-pressed="false">'
      + PEEK_ICON + '</button>'
      + '</div>'
      + '<div class="cardosrc" data-slot-src></div>'
      /* 放送状态徽章：数据来自列表里的 bgmEps / bgmAired / bgmFinished，
         没有数据就不渲染（见 paintAirBadge）。 */
      + '<div class="andair" data-air hidden></div>'
      /* 停靠抽屉：信息与标签全部收进同宽下拉抽屉，首屏行高恒定。 */
      + '<div class="andet-drop-host" data-andet-drop-host="facts">'
      + '<button class="pd-facts-tog andet-field" type="button" data-pd-facts-tog aria-expanded="false">'
      + '<span class="andet-field-v">' + esc([
          s.online ? onlineSrcName(s) : fmtBytes(s.bytes),
          s.online ? '' : (s.tag || ''),
          seenSummary
        ].filter(Boolean).join(' · ') || '详细信息') + '</span>'
      + '<i class="andet-chev" aria-hidden="true">▾</i></button>'
      + '<div class="andet-drop" data-andet-drop="facts" aria-hidden="true">'
      + '<div class="andet-drop-body" data-andet-drop-body></div></div>'
      + '</div>'
      + '<div class="andet-drop-host" data-andet-drop-host="tags">'
      + '<button class="pd-tags-tog andet-field" type="button" data-pd-tags-tog aria-expanded="false" hidden>'
      + '<span class="andet-field-k">标签</span>'
      + '<span class="andet-field-v" data-pd-tags-preview></span>'
      + '<i class="andet-chev" aria-hidden="true">▾</i></button>'
      + '<div class="andet-drop" data-andet-drop="tags" aria-hidden="true">'
      + '<div class="andet-drop-body" data-andet-drop-body></div></div>'
      + '</div>'
      + '<dl class="infolist">' + dl + '</dl>'
      + '<div class="cardosfacts" data-slot-facts></div>'
      /* 标签（Bangumi，跟评分同一次请求）：超过 10 个先折叠。 */
      + '<div class="cardostags" data-card-tags hidden>'
      + '<b class="cardostags-h">标签</b>'
      + '<div class="cardostags-list" data-card-taglist></div>'
      + '<button class="ghost small cardostags-more" type="button" data-tagmore hidden></button>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="dlright">'
      /* 右侧也和搜索页一致：标题（+ 页签）+ 简介，下面是选集。
         标题 / 简介 / 事实表都是在线面板建好后搬进来的（onsrcHoist），
         搬节点不复制。 */
      + '<div class="cardmain">'
      + '<div class="osnamerow">'
      + '<b class="osname" data-card-name>' + esc(s.name) + '</b>'
      + '<span class="cardosname" data-slot-name></span>'
      + (!s.online && s.dir
        ? '<button class="ghost small oskeep on" type="button" data-card-keep title="点击选择仅删本地文件夹或整个卡全删">本地已有</button>'
        : (s.online
          ? '<button class="ghost small oskeep' + (s._unkept ? '' : ' on') + '" type="button" data-card-keep title="'
            + (s._unkept ? '在动画库留一张卡 —— 没有本地文件，点开还是这一页' : '再点一下从动画库移出（本地文件一个都不动）') + '">'
            + (s._unkept ? '存进动画库' : '已存进动画库') + '</button>'
          : ''))
      + '<div class="andetseg seg" data-andetseg><span class="seg-thumb" aria-hidden="true"></span>'
      /* 2026-11-26：和搜索页对齐 —— 在线看排第一，开卡默认就进在线看。 */
      + '<button class="on" type="button" data-a="onsrc" data-osw="online"'
      + ' title="查在线源：这里换成本番的线路 × 集数，点一集就播，不用等下载">在线看</button>'
      + '<button type="button" data-osw="local">剧集</button>'
      + '</div>'
      + '</div>'
      + '<div class="carddesc" data-slot-desc></div>'
      + '</div>'
      + '<div class="dlrightnav">'
      + '<div class="dlrnav-l">'
      /* data-local：切回剧集时还原本地集数（在线看那份由 onsrc 同步过来） */
      + '<b class="dlrnav-count" data-dlrn-count data-local="共 ' + s.count + ' 集">'
      + '共 ' + s.count + ' 集</b>'
      + '<span class="epjump-slot" data-epjump-slot hidden></span>'
      /* 补齐缺集放在「共 N 集」右边，再右边才是「缺 N 集」。
         顺序钉死在结构里，**不许**用 margin/fixed width 摆 —— 「N 集」随时会变宽。 */
      + '<button class="ghost small" type="button" data-a="fill"'
      + (missing.length ? '' : ' hidden') + '>补齐缺集</button>'
      + '<em class="anilack"' + (missing.length ? '' : ' hidden') + '>'
      + (missing.length ? '缺 ' + missing.length + ' 集' : '') + '</em>'
      + '<span class="dlrnav-r">'
      + '<button class="ghost small" type="button" data-a="epmode"'
      + ((s.eps && s.eps.length) ? '' : ' hidden') + '>选择</button>'
      + '<button class="ghost small" type="button" data-a="epall" hidden>全选</button>'
      + '<button class="danger small" type="button" data-a="del" hidden>删除选中</button>'
      + '<button class="ghost small" type="button" data-a="epcancel" hidden>取消</button>'
      + '</span>'
      + '</div>'
      + '</div>'
      + '<div class="dlrightbody">'
      + '<div class="fillbox" data-fillbox hidden></div>'
      + pendHtml
      + '<div class="eplist"></div>'
      /* 0 本地文件时不摆提示卡 —— 副标题就是一行可点的
         「去搜索」：纯文字 + accent 色加粗，不画框不摆路径。点击走「换源」
         同一条 openFinder(番名)，搜索栏已预填。「补齐缺集」照旧按 Bangumi
         已放送算，点了直接下进这个番目录。 */
      + (inLib && !s.eps.length ?
        '<div class="andgo">这部还没下载 —— '
        + '<span class="andgolink" data-a="gosearch" role="button" tabindex="0">'
        + '去搜索挑一个源</span></div>' : '')
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="mfoot">'
      /* 站外那三颗和操作按钮同住底栏一行 —— 既不单开一行（他嫌"多开一行"），
         也不去挤信息表（挤在右上也难看）。 */
      + '<span class="andfootlinks">' + siteBtns + '</span>'
      + '<span class="andfootacts">'
      + '<button class="ghost small andfinbtn" type="button" data-a="finished" aria-pressed="false">'
      + (window.ICON ? ICON.svg('check', 14) : '') + '<span>标为已看完</span></button>'
      + '<button class="ghost small" type="button" data-a="dir">打开所在目录</button>'
      + '<button class="primary" type="button" data-a="play"'
      + (first ? '' : ' disabled title="还没有可播的集（下载中）"') + '>'
      + esc((watchInfo && watchInfo.playLabel) || '播放第一集') + '</button>'
      + '</span>'
      + '</div>'
      + '</div>';
    return { wrap: wrap, first: first, covSrc: covSrc, haveEps: haveEps, missing: missing };
  }

  /* ---------------- 停靠抽屉内的信息/标签下拉抽屉（同宽下拉面板，不撑高首屏） ---------------- */
  function dropHost(wrap, kind) {
    return (wrap && wrap.querySelector) ? wrap.querySelector('[data-andet-drop-host="' + kind + '"]') : null;
  }
  function isDrawerOpen(wrap, kind) {
    var host = dropHost(wrap, kind);
    return !!(host && host.classList.contains('open'));
  }
  function closeDrawer(wrap) {
    if (!wrap) return;
    var openHosts = wrap.querySelectorAll ? wrap.querySelectorAll('.andet-drop-host.open') : [];
    Array.prototype.forEach.call(openHosts, function (host) {
      host.classList.remove('open');
      var btn = host.querySelector('.andet-field');
      if (btn) { btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
      var drop = host.querySelector('.andet-drop');
      if (drop) drop.setAttribute('aria-hidden', 'true');
    });
    var pop = wrap._andetEscPop;
    if (pop) { wrap._andetEscPop = null; try { pop(); } catch (e) { /* Esc 栈已收 */ } }
    var onDoc = wrap._andetDocDown;
    if (onDoc) {
      wrap._andetDocDown = null;
      if (document.removeEventListener) document.removeEventListener('pointerdown', onDoc, true);
    }
  }
  function openDrawer(wrap, kind, html) {
    var host = dropHost(wrap, kind);
    if (!host) return;
    closeDrawer(wrap);
    var btn = host.querySelector('.andet-field');
    var drop = host.querySelector('.andet-drop');
    var body = host.querySelector('[data-andet-drop-body]');
    if (body) body.innerHTML = html || '';
    host.classList.add('open');
    if (btn) { btn.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); }
    if (drop) drop.setAttribute('aria-hidden', 'false');
    if (window.MHESC && typeof window.MHESC.push === 'function') {
      wrap._andetEscPop = window.MHESC.push(function () { closeDrawer(wrap); }, { modal: true });
    }
    var onDoc = function (ev) {
      if (!host.contains(ev.target)) closeDrawer(wrap);
    };
    wrap._andetDocDown = onDoc;
    if (document.addEventListener) document.addEventListener('pointerdown', onDoc, true);
  }
  function toggleDrawer(wrap, kind, html) {
    if (isDrawerOpen(wrap, kind)) closeDrawer(wrap);
    else openDrawer(wrap, kind, html);
  }
  function factsRowsHtml(wrap) {
    var rows = [];
    var push = function (dt, dd) { if (dt && dd) rows.push([dt.textContent || '', dd.textContent || '']); };
    var osing = wrap.classList && wrap.classList.contains('osing');
    if (!osing) {
      var il = wrap.querySelector('.infolist');
      if (il) {
        var dts = il.querySelectorAll('dt');
        var dds = il.querySelectorAll('dd');
        for (var i = 0; i < dts.length; i++) push(dts[i], dds[i]);
      }
    }
    var cf = wrap.querySelector('.cardosfacts');
    if (cf) {
      Array.prototype.forEach.call(cf.querySelectorAll('.osfacts > div'), function (row) {
        push(row.querySelector('dt'), row.querySelector('dd'));
      });
    }
    if (!rows.length) return '<div class="andet-drop-empty">暂无更多信息</div>';
    return '<dl class="andet-drop-facts">' + rows.map(function (r) {
      return '<div><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>';
    }).join('') + '</dl>';
  }
  function tagsDropHtml(tags) {
    return '<div class="andet-drop-tags">' + tags.map(function (t) {
      return '<button class="ostag" type="button" data-ostag="' + esc(t) + '">' + esc(t) + '</button>';
    }).join('') + '</div>';
  }
  function toggleFactsDrawer(K) {
    var wrap = K && K.wrap;
    if (!wrap) return;
    toggleDrawer(wrap, 'facts', factsRowsHtml(wrap));
  }

  /** 站外链接与标签（两者都只动这张卡的 DOM）。 */
  function wireLinks(K) {
    var s = K.s, wrap = K.wrap;
    var getBgmUrl = K.getBgmUrl, openTagPick = K.openTagPick;
    var isStale = K.isStale || function () { return false; };
    wrap.querySelectorAll('[data-site]').forEach(function (b) {
      var k = b.getAttribute('data-site');
      var known = (s.sites || {})[k] || (k === 'bangumi' ? getBgmUrl() : '');
      /* 没缓存的那一家：title 说清楚"第一次点要查一下"，别让人以为坏了 */
      if (!known) b.title = '这一部还没查过，第一次点会去 ' + b.textContent + ' 找一下';
      /* 点击时**现读** s.sites —— 静默预取可能在这之间刚好回来，那就直接跳 */
      b.onclick = function () {
        openSite(k, s.name, b, (s.sites || {})[k] || (k === 'bangumi' ? getBgmUrl() : ''));
      };
    });
    /* 卡片一打开就**静默**把缺的那几家补齐（不显示"查找中"、失败也不吵）——
       用户看信息的这几秒正好够跑完，等他真去点就是秒开。后端会落盘，下次连
       这几个请求都不用。
       ★ 但有缓存的跳过；未缓存的**延到空闲时段**再发（requestIdleCallback /
       ≥900ms 兜底），面板关掉或切走就不发，避免和首屏 / 在线源抢并发。 */
    var pend = SITES.filter(function (x) { return !((s.sites || {})[x.key]); });
    if (pend.length) {
      var run = function () {
        if (typeof document !== 'undefined' && document.hidden) return;
        pend.forEach(function (x) {
          if (isStale()) return;
          post('/api/anime/site', { site: x.key, name: s.name })
            .then(function (r) {
              if (r && r.url) { s.sites = s.sites || {}; s.sites[x.key] = r.url; }
            })
            .catch(function () { /* 静默：点的时候还会再试一次 */ });
        });
      };
      if (typeof window !== 'undefined' && window.requestIdleCallback) {
        window.requestIdleCallback(run, { timeout: 2200 });
      } else {
        var _tid = setTimeout(run, 900);
        if (_tid && _tid.unref) _tid.unref();
      }
    }
    wrap._andetOpenTagPick = openTagPick;
    Array.prototype.forEach.call(wrap.querySelectorAll('.andet-drop-host'), function (host) {
      if (host.addEventListener) host.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    });
    if (wrap.addEventListener) wrap.addEventListener('click', function (ev) {
      var t = ev.target;
      var b = t && t.closest && t.closest('.andet-drop [data-ostag]');
      if (b && wrap._andetOpenTagPick) {
        var tag = b.getAttribute('data-ostag');
        closeDrawer(wrap);
        wrap._andetOpenTagPick(tag);
      }
    });
    (function paintTags() {
      var box = wrap.querySelector('[data-card-tags]');
      var listEl = wrap.querySelector('[data-card-taglist]');
      var more = wrap.querySelector('[data-tagmore]');
      var tagsHost = wrap.querySelector('[data-andet-drop-host="tags"]');
      var tagsTog = wrap.querySelector('[data-pd-tags-tog]');
      var tagsPreview = wrap.querySelector('[data-pd-tags-preview]');
      if (!box || !listEl || !more) return;
      var tags = (s.tags || []).map(function (t) {
        return typeof t === 'string' ? t : (t && t.name) || '';
      }).filter(function (t) { return !!t; });
      if (!tags.length) { box.hidden = true; if (tagsHost) tagsHost.hidden = true; return; }
      if (tagsHost) tagsHost.hidden = false;
      if (tagsTog) tagsTog.hidden = false;
      if (tagsPreview) tagsPreview.textContent = tags.slice(0, 3).join(' / ') + (tags.length > 3 ? ' …' : '');
      var open = false, MAX = 10;
      var draw = function () {
        var show = open ? tags : tags.slice(0, MAX);
        listEl.innerHTML = show.map(function (t) {
          return '<button class="ostag" type="button" data-ostag="' + esc(t) + '">'
            + esc(t) + '</button>';
        }).join('');
        box.classList.toggle('is-open', open);
        var rest = tags.length - MAX;
        more.hidden = rest <= 0;
        more.textContent = open ? '收起' : ('更多 ' + rest);
      };
      more.onclick = function () { open = !open; draw(); };
      listEl.onclick = function (ev) {
        var b = ev.target.closest && ev.target.closest('[data-ostag]');
        if (b) openTagPick(b.getAttribute('data-ostag'));
      };
      if (tagsTog) tagsTog.onclick = function () { toggleDrawer(wrap, 'tags', tagsDropHtml(tags)); };
      box.hidden = false;
      draw();
    })();
  }

  function syncKeepBtn(K) {
    var s = K.s, wrap = K.wrap;
    var btn = wrap.querySelector('[data-card-keep]');
    if (!btn) return;
    if (!s.online && s.dir) {
      btn.classList.add('on');
      btn.textContent = '本地已有';
      btn.title = '点击选择仅删本地文件夹或整个卡全删';
    } else {
      var kept = !s._unkept;
      btn.classList.toggle('on', kept);
      btn.textContent = kept ? '已存进动画库' : '存进动画库';
      btn.title = kept
        ? '再点一下从动画库移出（本地文件一个都不动）'
        : '在动画库留一张卡 —— 没有本地文件，点开还是这一页';
    }
  }

  /* 打开详情时向服务端取 kept 真值（列表缓存/旧 _unkept 可能过期：卡从动画库删了或
     从回收站恢复后，这里异步刷新按钮文案并同步 s._unkept；失败保留旧逻辑）。 */
  function refreshKeep(K) {
    var s = K && K.s;
    if (!s || !s.online || !s.name) return;
    var isStale = K.isStale || function () { return false; };
    post('/api/anime/online/state', { name: s.name }).then(function (r) {
      if (!r || typeof r.kept === 'undefined') return;
      if (isStale() || !s.online) return;
      var kept = !!r.kept;
      s._unkept = !kept;
      if (typeof K.setInLib === 'function') K.setInLib(kept);
      if (typeof K.setFinBtnHidden === 'function') K.setFinBtnHidden(!kept);
      if (typeof K.setDirBtnHidden === 'function') K.setDirBtnHidden(!kept);
      syncKeepBtn(K);
    }).catch(function () { /* 查询失败：保留旧逻辑 */ });
  }

  function handleLocalRemoved(K, mode) {
    var s = K.s;
    if (mode === 'all') {
      K.close();
      return;
    }
    if (mode === 'folder') {
      s.dir = '';
      s.online = true;
      s._unkept = false;
      s.eps = [];
      s.count = 0;
      K.setDirBtnHidden(true);
      syncKeepBtn(K);
      K.paintLocalEps();
      if (!K.isOSON()) K.detOpen();
    }
  }

  function bindKeep(K) {
    var s = K.s, wrap = K.wrap;
    var cardKeepBtn = wrap.querySelector('[data-card-keep]');
    if (cardKeepBtn) {
      cardKeepBtn.onclick = function () {
        if (!s.online && s.dir && removeLocalAnime) {
          cardKeepBtn.disabled = true;
          removeLocalAnime({
            title: s.name || '', dir: s.dir,
            sid: s.sid || '', source: s.source || '', cover: s.cover || '',
            year: s.year || '', kind: s.kind || '', status: s.status || '',
            desc: s.desc || '', eps: Number(s.count || 0)
          }).then(function (res) {
            cardKeepBtn.disabled = false;
            if (res) handleLocalRemoved(K, res.mode);
          });
          return;
        }
        if (s.online) {
          var want = !!s._unkept;
          cardKeepBtn.disabled = true;
          post('/api/anime/online/keep', {
            name: s.name || '', sid: s.sid || '', source: s.source || '',
            cover: s.cover || '', year: s.year || '', kind: s.kind || '',
            status: s.status || '', desc: s.desc || '',
            eps: Number(s.count || 0), on: want
          }).then(function (r) {
            cardKeepBtn.disabled = false;
            if (!r || !r.ok) { toast('没存成：' + ((r && r.error) || '未知原因'), 4600); return; }
            s._unkept = !r.kept;
            K.setInLib(!!r.kept);
            K.setFinBtnHidden(!r.kept);
            K.setDirBtnHidden(!r.kept);
            syncKeepBtn(K);
            toast(r.kept
              ? ('已存进动画库：' + (s.name || '') + '（没有本地文件，点开还是这一页）')
              : '已从动画库移出（本地文件一个都没动）', 4400);
            load();
          }).catch(function (e) {
            cardKeepBtn.disabled = false;
            toast('没存成：' + ((e && e.message) || e), 4600);
          });
        }
      };
    }
  }

  return {
    build: build,
    wireLinks: wireLinks,
    syncKeepBtn: syncKeepBtn,
    handleLocalRemoved: handleLocalRemoved,
    bindKeep: bindKeep,
    refreshKeep: refreshKeep,
    toggleFactsDrawer: toggleFactsDrawer,
    closeDrawer: closeDrawer,
    isDrawerOpen: isDrawerOpen
  };
};
