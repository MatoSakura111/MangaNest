/** 详情子模块：fill.js（从 anime-detail.js 拆分）：补集面板 / 放送徽章与追更缺集 / 下载中行与轮询。 */
window.MHANIME_DETAIL_FILL = function (D) {
  'use strict';
  var ctx = D.ctx, esc = D.esc, api = D.api, post = D.post, toast = D.toast,
      MHMOTION = D.MHMOTION, pendLine = D.pendLine, fillMissing = D.fillMissing,
      wireBrush = D.wireBrush;

  /** 每张详情卡各一份：补集面板、下载中行与轮询都只属于当前卡片。 */
  function create(K) {
    var s = K.s, wrap = K.wrap;
    var haveEps = K.haveEps;
    var missing = K.missing;
    /** 列表刷新后同一张卡的最新数据（徽章 / 补集都吃最新那份，别停在开卡那一刻）。 */
    function freshSeries() {
      var dataNow = (typeof ctx.data === 'function' ? ctx.data() : null) || {};
      var hit = (dataNow.series || []).filter(function (x) { return s.dir && x.dir === s.dir; })[0];
      return hit || s;
    }
    /** 补集面板只有这一个入口：「补齐缺集」按钮和徽章上的「缺 X 集」都走它。 */
    function openFillBox() {
      var box = wrap.querySelector('[data-fillbox]');
      if (!box) return;
      if (!missing.length) {
        /* 徽章按 Bangumi 已放送算出缺集、而 aired 接口还没回来：同一口径现算，别开空面板。 */
        var aired = Math.max(0, Number(freshSeries().bgmAired) || 0);
        for (var n = 1; n <= aired; n++) if (haveEps.indexOf(n) < 0) missing.push(n);
      }
      box.hidden = false;
      box.innerHTML = '<div class="tphint">在本页直接补，下载自动落到 '
        + esc(s.dir) + '。点一下切换，按住拖动可批量选。</div><div class="filllist">'
        + missing.map(function (n) {
          return '<div class="tpfile sel" data-e="' + n + '">'
            + '<span class="tpep">E' + (n < 10 ? '0' : '') + n + '</span>'
            + '<span class="tpname">第 ' + n + ' 集</span></div>';
        }).join('') + '</div>'
        + '<div class="fillacts"><button class="primary small" type="button" data-a="fillgo">'
        + '搜索并补齐</button><span data-fillmsg></span></div>';
      wireBrush(box.querySelector('.filllist'), '.tpfile',
        function (el) { return el.classList.contains('sel'); },
        function (el, on) { el.classList.toggle('sel', on); });
      box.querySelector('[data-a="fillgo"]').onclick = function () {
        var want = Array.prototype.slice.call(box.querySelectorAll('.tpfile.sel'))
          .map(function (x) { return Number(x.getAttribute('data-e')); });
        if (!want.length) { toast('没勾任何集'); return; }
        var msg = box.querySelector('[data-fillmsg]');
        msg.textContent = '正在搜资源…';
        fillMissing(s.name, s.dir, want, function (res) {
          msg.textContent = !res.ok ? ('没补成：' + res.error)
            : ('已交给下载引擎：补 ' + res.got + ' 集'
               + (res.no.length ? '；没找到 ' + res.no.length + ' 集' : '')
               + '，下好自动进剧集');
        });
      };
    }
    function bindFill() {
      var fillBtn = wrap.querySelector('[data-a="fill"]');
      if (fillBtn) fillBtn.onclick = openFillBox;
    }
    /** 放送状态徽章。数据来自列表里的 bgmEps / bgmAired / bgmFinished：
     *    已完结 → 「已完结 · 全 N 集」（中性）
     *    连载中 → 「连载中 · 更至第 A 集 / 共 N 集」（N 未知写 ?，强调色）
     *    未开播 → 「未开播」（中性）
     *    无数据 → 不显示
     *  本地那一行：本地 L 集；L < bgmAired 时追加「缺 X 集」，点它等于「补齐缺集」。 */
    function paintAirBadge() {
      var el = wrap.querySelector('[data-air]');
      if (!el) return;
      var cur = freshSeries();
      var hasFin = typeof cur.bgmFinished === 'boolean';
      var eps = Math.max(0, Number(cur.bgmEps) || 0);
      var aired = Math.max(0, Number(cur.bgmAired) || 0);
      var main = '', tone = 'mute';
      if (hasFin && cur.bgmFinished && eps > 0) {
        main = '已完结 · 全 ' + eps + ' 集';
      } else if (!cur.bgmFinished && aired > 0) {
        main = '连载中 · 更至第 ' + aired + ' 集 / 共 ' + (eps > 0 ? eps : '?') + ' 集';
        tone = 'accent';
      } else if (!cur.bgmFinished && aired === 0 && eps > 0) {
        main = '未开播';
      } else {
        el.hidden = true;
        el.innerHTML = '';
        return;
      }
      var localN = haveEps.length;
      var lack = aired > localN ? (aired - localN) : 0;
      el.hidden = false;
      el.className = 'andair ' + tone;
      el.innerHTML = '<span class="andair-main">' + esc(main) + '</span>'
        + (s.online ? ''
          : '<span class="andair-sub' + (lack ? ' lack' : '') + '"'
            + (lack ? ' role="button" tabindex="0" title="点它补齐缺集"' : '') + '>'
            + '本地 ' + localN + ' 集' + (lack ? ' · 缺 ' + lack + ' 集' : '') + '</span>');
      var sub = el.querySelector('.andair-sub.lack');
      if (sub) {
        sub.onclick = openFillBox;
        sub.onkeydown = function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openFillBox(); }
        };
      }
    }
    function fetchAired() {
 /* ★ 详情弹层不能只按本地最大集号算缺集 ——
         图4 里本地 1~3 集看着「齐了」，结果「补齐缺集」按钮根本没渲染出来，
         用户想下缺的集连入口都找不到；而追更按 Bangumi 已放送 7 集算出缺 4 集。
         两边必须用同一口径。目录名带 [bgm-554779] 时后端直接直达条目。 */
      api('/api/anime/aired?q=' + encodeURIComponent(s.name)
          + '&dir=' + encodeURIComponent(s.dir)).then(function (r) {
        if (!r || !r.ok) return;
        K.setBgm(r.url || '', r.id || 0);
        var gap = (r.missing || []).filter(function (n) { return haveEps.indexOf(n) < 0; });
        if (!gap.length) { paintAirBadge(); return; }
        missing = gap;
        var lack = wrap.querySelector('.anilack');
        var fb = wrap.querySelector('[data-a="fill"]');
        if (lack) { lack.textContent = '缺 ' + gap.length + ' 集'; lack.hidden = false; }
        if (fb) fb.hidden = false;
        bindFill();
        paintAirBadge();
 /* ★ （「补齐缺集…没有提前加载好，导致使用后等了
           好多秒」）：确认真的缺集了，就趁用户还在看信息，把四源搜索先在后台跑掉。
           点「搜索并补齐」时后端直接命中缓存。纯静默 —— 失败也照旧现搜。 */
        post('/api/anime/fill/warm', { name: s.name }).catch(function () {
          /* 静默：预热失败不影响详情页，点搜索时还会现搜 */
        });
      }).catch(function () {
        /* 静默：打开详情失败由面板自己的错误行说明 */
      });
    }
 /* ---- 下载中那一行：文本 / 出现 / 收尾都从这里走 ----
       「退出卡后再进入，这个位置得等一两秒才显示下载速度，
       这不应该也得很轻松做到一直显示吧？」——以前这一行只会渲染打开卡片那一刻
列表快照里的 pending，真实速度要等 3 秒后的整库轮询。现在直接读下载任务
        （/api/anime/dl/list，轻），1.8 秒一次，打开就有。 */
    var pendLast = '';
    var pendRefreshing = false;
    function pendRow() { return wrap.querySelector('[data-pendrow]'); }
    function paintPending(p, full) {
      if (K.isClosed()) return;
      var row = pendRow();
      if (!p) {
        /* full = 这份结果就是 qB 的全部任务：行还在说明任务已经没了（下完/被删），
           交给 refreshDetail 重开，把这一行换成真剧集。防抖一次 —— 重开要几百
           毫秒，1.8 秒的轮询会在它完成前再打一拍。 */
        if (full && row && !pendRefreshing) { pendRefreshing = true; D.refreshDetail(); }
        return;
      }
      var txt = pendLine(p);
      if (txt === pendLast && row) return;
      pendLast = txt;
      if (row) {
        var sp = row.querySelector('span');
        if (sp) sp.textContent = txt;
        return;
      }
      row = document.createElement('div');
      row.className = 'andepending';
      row.setAttribute('data-pendrow', '1');
      row.innerHTML = '<b>正在下载</b><span></span><span class="sp"></span>'
        + '<button class="ghost small" type="button" data-a="research">换源</button>';
      row.querySelector('span').textContent = txt;
      K.bindResearch(row);
      /* 位置和首屏渲染时一致：补齐面板下面、剧集列表上面 */
      var fillBox = wrap.querySelector('[data-fillbox]');
      var epListEl = wrap.querySelector('.eplist');
      var anchor = (fillBox && !fillBox.hidden) ? fillBox : null;
      if (anchor) anchor.parentNode.insertBefore(row, anchor.nextSibling);
      else if (epListEl && epListEl.parentNode) {
        epListEl.parentNode.insertBefore(row, epListEl);
      } else wrap.querySelector('.mbody').appendChild(row);
      /* 新行到达统一走 ANIM.paneIn 原位短淡化（零位移，自带 reduced-motion 守卫） */
      if (window.ANIM && ANIM.paneIn) ANIM.paneIn(row, { axis: 'none' });
    }
    /* 这个番目录下的下载任务（最新的那条）。路径比较不分大小写 ——
       任务的落点和索引里的 dir 大小写不一定一样。 */
    function pendOfDir(items) {
      var d = String(s.dir || '').toLowerCase();
      if (!d) return null;
      var hit = null;
      (items || []).forEach(function (t) {
        if (float(t.progress) >= 0.999) return;
        var p = String(t.path || '').toLowerCase();
        var c = String(t.content_path || '').toLowerCase();
        var mine = p === d || p.indexOf(d + '\\') === 0
          || c === d || c.indexOf(d + '\\') === 0;
        if (!mine) return;
        if (!hit || (t.added || 0) >= (hit.added || 0)) hit = t;
      });
      return hit;
    }
    function float(v) { return Number(v) || 0; }
    /* 遮罩不接点击：详情铺开时它就是工作区，空白处误触不该等于 Esc
       （播放器停靠着的时候，一点就把卡片收走、播放器被迫换版式）。
       关门只认标题栏 ×、Esc、播放器自己的 ×。 */
    /* 详情页不是快照（「我换了有四集的源，为什么还是旧的？
 不能实时变更吗」）。拆成两条：
         · 下载中那一行读下载任务，1.8 秒一次 —— 轻，打开就显示速度；
         · 集数 / 体积要重扫全库，6 秒一次。
       以前只有一个 3 秒的 setInterval：第一拍就要等 3 秒，而且读的是列表快照，
       所以「退出卡再进来」那一行先是 0 速。 */
    var listAt = 0;
    /* FE-11: debounce/in-flight guard for full-card refreshDetail from polling. */
    var lastRefreshAt = 0;
    var refreshInFlight = false;
    function requestRefresh() {
      if (refreshInFlight) return;
      var now = Date.now();
      if (now - lastRefreshAt < 15000) return;
      lastRefreshAt = now;
      refreshInFlight = true;
      var done = function () { refreshInFlight = false; };
      try {
        var p = D.refreshDetail();
        if (p && typeof p.then === 'function') p.then(done, done);
        else done();
      } catch (e) {
        done();
        console.warn('[detail/fill] refreshDetail failed', e);
      }
    }
    function liveTick() {
      if (K.isClosed() || document.hidden || !K.isInLib()) return;
      /* 纯在线卡没有本地目录，也就不可能有下载任务 —— 那半截轮询直接跳过
         （集数 / 体积那一截照跑，在线卡的点亮数字也会变）。 */
      if (!s.online) {
        api('/api/anime/dl/list').then(function (r) {
          if (K.isClosed()) return;
          paintPending(pendOfDir((r && r.items) || []), true);
        }).catch(function () { /* 引擎没开：那一行保持原样 */ });
      }

      var now = Date.now();
      if (now - listAt < 6000) return;
      listAt = now;
      api('/api/anime/list?fresh=1').then(function (d) {
        if (K.isClosed()) return;
        var ns = (d.series || []).filter(function (x) { return x.dir === s.dir; })[0];
        if (!ns) return;
        var bytesEl = wrap.querySelector('[data-bytes-fact]');
        if (bytesEl && !ns.online) bytesEl.textContent = fmtBytes(ns.bytes);
        if (ns.pending) { paintPending(ns.pending); }
        else if (pendRow()) { requestRefresh(); return; }   // 下完 → 重开显示剧集
        if (ns.count !== s.count) requestRefresh();
      }).catch(function () { /* 轮询失败不打扰 */ });
    }

    return {
      bindFill: bindFill,
      fetchAired: fetchAired,
      paintAirBadge: paintAirBadge,
      liveTick: liveTick
    };
  }
  return { create: create };
};
