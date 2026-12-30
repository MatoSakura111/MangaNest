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
    /* 详情关闭后置 true：让所有异步回调（liveTick / 轮询 / fetchAired.then）直接短路，
       避免闭包里 s / wrap 已置 null 后仍被访问抛错。 */
    var disposed = false;
    /* aired 统一走详情层的带缓存/单飞加载器（与预热共用同一 URL/key）；缺省回落到
       全局共享加载器 window.MHANIMEMETA.loadAired，不再自拼第二套 URL。 */
    var loadAired = (D && D.loadAired) ? D.loadAired : function (ss) {
      if (typeof window !== 'undefined' && window.MHANIMEMETA && window.MHANIMEMETA.loadAired) {
        return window.MHANIMEMETA.loadAired(ss);
      }
      return Promise.resolve({ ok: false });
    };
    function stale() { return !!(disposed || (K.isStale && K.isStale())); }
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
      /* 重开面板：清掉上一批残留的完成/错误文案状态（下载还在跑则保留「下载中」） */
      if (dlState === 'done' || dlState === 'err' || dlState === 'local') { dlState = ''; dlTick = null; }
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
          var m = box.querySelector('[data-fillmsg]') || msg;
          if (!m) return;
          if (!res.ok) { m.textContent = '没补成：' + res.error; return; }
          var hs = res.hashes || [], ex = res.existing || [];
          /* 本地已有（或同目录本就有补集任务在跑）：不另起下载，等下一拍 liveTick 对账 */
          if (res.got > 0 || hs.length || !ex.length) {
            m.textContent = res.got > 0
              ? ('已交给下载引擎：补 ' + res.got + ' 集'
                 + (res.no.length ? '；没找到 ' + res.no.length + ' 集' : '')
                 + '，完成后自动刷新')
              : ('本地已有第 ' + ex.join('、') + ' 集，正在刷新剧集…');
            if (res.got > 0 || hs.length) dlState = 'busy';
            return;
          }
          dlState = 'local';
          m.textContent = '第 ' + ex.join('、') + ' 集本地已有，正在刷新剧集…';
          scanDirThrottled(15000);
          dlTick = { at: Date.now(), step: 0 };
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
      if (!s || !wrap || stale()) return;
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
      if (!s || disposed) return Promise.resolve();
 /* ★ 详情弹层不能只按本地最大集号算缺集 ——
         图4 里本地 1~3 集看着「齐了」，结果「补齐缺集」按钮根本没渲染出来，
         用户想下缺的集连入口都找不到；而追更按 Bangumi 已放送 7 集算出缺 4 集。
         两边必须用同一口径。目录名带 [bgm-554779] 时后端直接直达条目。 */
      loadAired(s).then(function (r) {
        if (stale()) return;   /* 已切到别的番 / 关掉：丢弃旧响应，不写 DOM */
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
    /* 补集面板文案状态机：busy=还有任务在跑 / wait=任务跑了但列表还没见着 / done=刚下完 / err=批次出错 /
       local=本地已有刚扫过。文案只写 textContent，不做两段动画。 */
    var dlState = '', dlTick = null, dlScanAt = 0;
    function fillMsgEl() { return wrap.querySelector('[data-fillmsg]'); }
    function setFillMsg(t) { var m = fillMsgEl(); if (m) m.textContent = t; }
    function scanDirThrottled(minGap) {
      var now = Date.now();
      if (!s.dir || now - dlScanAt < (minGap || 15000)) return;
      dlScanAt = now;
      post('/api/anime/scan', { roots: [s.dir], why: '补齐对账' }).catch(function () { /* 对账失败不打扰 */ });
    }
    /** 按下载任务刷新补集面板文案；返回 true 表示本轮看到了本目录上的任务。 */
    function watchFill(items, full) {
      var m = fillMsgEl();
      if (!m || !dlState) return false;
      var d = String(s.dir || '').toLowerCase();
      var mine = (items || []).filter(function (t) {
        if (!d) return false;
        var p = String(t.path || '').toLowerCase(), c = String(t.content_path || '').toLowerCase();
        return p === d || p.indexOf(d + '\\') === 0 || c === d || c.indexOf(d + '\\') === 0;
      });
      var active = mine.filter(function (t) { return !t.done && String(t.state || '').toLowerCase() !== 'error'; });
      var errored = mine.filter(function (t) { return String(t.state || '').toLowerCase() === 'error'; });
      if (dlState === 'busy' || dlState === 'wait') {
        if (active.length) {
          dlState = 'busy';
          setFillMsg('下载中，完成后自动刷新');
          return true;
        }
        if (!full || dlState === 'wait') return mine.length > 0 || !full;
        if (errored.length) {
          dlState = 'err';
          setFillMsg('部分任务出错，可稍后重试补齐');
          dlTick = { at: Date.now(), step: 2 }; return true;
        }
        if (mine.some(function (t) { return t.done === true; })) {
          dlState = 'done'; dlTick = { at: Date.now(), step: -1 };
          setFillMsg('下载完成，正在刷新剧集…');
          scanDirThrottled(10000);
          return true;
        }
        /* 列表里没有本目录任务了：可能刚入队还没列出，几拍没见着就明确告知 */
        dlState = 'wait'; dlTick = { at: Date.now(), step: 0 };
        setFillMsg('下载中，完成后自动刷新');
        return false;
      }
      return mine.length > 0;
    }
    function tickFill() {
      var m = fillMsgEl();
      if (!m || !dlTick) { dlTick = null; return; }
      var el = Date.now() - dlTick.at;
      if (dlTick.step < 0) {
        /* 下载完成后：fresh 列表回来后看本地是否还缺集，只判一次 */
        if (!dlTick.seen) { if (el < 1200) return; dlTick.seen = 1; }
        if (hasMissingNow(freshSeries())) setFillMsg('已刷新，仍有缺集，可稍后重试补齐');
        else setFillMsg('已刷新，本地剧集已更新');
        dlTick = { at: Date.now(), step: 2 };
        return;
      }
      if (dlTick.step === 0) {
        if (el < 8000) return;
        dlTick.step = 1; dlTick.at = Date.now();
        return;
      }
      if (dlTick.step === 1) {
        if (el < 10000) return;
        if (dlState === 'local') setFillMsg('已刷新，本地剧集已更新');
        dlTick = null;
        return;
      }
      if (dlTick.step === 2) {
        if (el < 3200) return;
        if (dlState === 'err') setFillMsg('部分任务出错，可稍后重试补齐');
        else setFillMsg('');
        dlTick = null;
      }
      /* 老的 error 批已过 3s 静默期：清回默认提示 */
    }
    function hasMissingNow(ns) {
      var aired = Math.max(0, Number(ns.bgmAired) || 0);
      var localN = haveEps.length;
      return (aired > 0 && localN < aired) || missing.length > 0;
    }
    function pendRow() { return wrap.querySelector('[data-pendrow]'); }
    /** 本地是否已齐（无缺集可下）：只有确认齐了才隐藏「正在下载」那一行，
     *  避免「齐了还显示正在下载」的误导。放送数据优先，没有就按本地无缺集判。 */
    function localCompleteNow() {
      var ns = freshSeries();
      var localN = haveEps.length;
      if (localN <= 0) return false;
      var aired = Math.max(0, Number(ns && ns.bgmAired) || 0);
      var epTotal = Math.max(0, Number(ns && ns.bgmEps) || 0);
      if (aired > 0) return localN >= aired;
      if (epTotal > 0 && ns && ns.bgmFinished) return localN >= epTotal;
      var count = Math.max(0, Number(ns && ns.count) || 0);
      return (!missing || missing.length === 0) && count > 0 && localN >= count;
    }
    function paintPending(p, full) {
      if (!s || !wrap || K.isClosed()) return;
      var row = pendRow();
      /* 本地已齐：冗余旧任务还在跑也不能显示成「正在下载」。有旧行就撤掉，
         只做 UI 隐藏（真正的带宽停止由后端清理冗余任务负责）。 */
      if (localCompleteNow()) {
        if (row) { row.remove(); pendLast = ''; }
        return;
      }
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
        var h0 = String(p.hash || '');
        row.setAttribute('data-hash', h0);
        var cb0 = row.querySelector('[data-a="dlcancel"]');
        if (cb0) cb0.setAttribute('data-hash', h0);
        return;
      }
      row = document.createElement('div');
      row.className = 'andepending';
      row.setAttribute('data-pendrow', '1');
      var phash = String(p.hash || '');
      row.setAttribute('data-hash', phash);
      row.innerHTML = '<b>正在下载</b><span></span><span class="sp"></span>'
        + '<button class="ghost small" type="button" data-a="research">换源</button>'
        + '<button class="ghost small" type="button" data-a="dlcancel" data-hash="'
        + esc(phash) + '">取消</button>';
      row.querySelector('span').textContent = txt;
      K.bindResearch(row);
      if (K.bindCancelDl) K.bindCancelDl(row);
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
    /* 只把「真正活动下载中」的任务算进那一行：已完成 / 近满 / 挂起 / 排队 /
       停住 / 出错 的都不算（librqbit 重启自动恢复的旧冗余任务常卡在 paused 等）。
       seeding 因 done 已先排除；initializing / live 算活动。 */
    function isActiveDl(t) {
      if (!t) return false;
      if (t.done === true) return false;
      if (float(t.progress) >= 0.999) return false;
      var st = String(t.state || '').toLowerCase();
      if (st === 'error' || st === 'stopped') return false;
      if (st.indexOf('paused') === 0) return false;
      if (st === 'queued' || st === 'stalled') return false;
      return true;
    }
    /* 这个番目录下的下载任务（最新的那条）。路径比较不分大小写 ——
       任务的落点和索引里的 dir 大小写不一定一样。 */
    function pendOfDir(items) {
      var d = String(s.dir || '').toLowerCase();
      if (!d) return null;
      var hit = null;
      (items || []).forEach(function (t) {
        if (!isActiveDl(t)) return;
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
      if (!s || !wrap || K.isClosed() || stale() || document.hidden || !K.isInLib()) return;
      /* 纯在线卡没有本地目录，也就不可能有下载任务 —— 那半截轮询直接跳过
         （集数 / 体积那一截照跑，在线卡的点亮数字也会变）。 */
      if (!s.online) {
        api('/api/anime/dl/list').then(function (r) {
          if (K.isClosed() || disposed || !s) return;
          var its = (r && r.items) || [];
          paintPending(pendOfDir(its), true);
          watchFill(its, true);
        }).catch(function () { /* 引擎没开：那一行保持原样 */ });
      }
      tickFill();

      var now = Date.now();
      if (now - listAt < 6000) return;
      listAt = now;
      api('/api/anime/list?fresh=1').then(function (d) {
        if (K.isClosed() || disposed || !s) return;
        var ns = (d.series || []).filter(function (x) { return x.dir === s.dir; })[0];
        if (!ns) return;
        var bytesEl = wrap.querySelector('[data-bytes-fact]');
        if (bytesEl && !ns.online) bytesEl.textContent = fmtBytes(ns.bytes);
        if (ns.pending) { paintPending(ns.pending); }
        else if (pendRow()) { requestRefresh(); return; }   // 下完 → 重开显示剧集
        if (ns.count !== s.count) requestRefresh();
        /* 对账：本目录已有 done:true 的任务（watch 恢复/刚下完）而 fresh 列表仍缺集 → 节流 scan（≥15s 同 dir） */
        var localN = (ns.eps || []).length;
        var aired = Math.max(0, Number(ns.bgmAired) || 0);
        if (aired > localN || missing.length > 0) scanDirThrottled(15000);
      }).catch(function () { /* 轮询失败不打扰 */ });
    }

    /* 详情关闭时由 anime-detail.js 统一调用：清掉本卡持有的 s / wrap / haveEps / missing 等
       闭包引用与下载中行、补集文案状态，让被摘除的 DOM 与系列对象可被 GC。回调已由
       K.isClosed()/stale()/disposed 守卫短路，置 null 安全不会抛。 */
    function dispose() {
      disposed = true;
      dlState = '';
      dlTick = null;
      pendLast = '';
      refreshInFlight = false;
      s = null;
      wrap = null;
      haveEps = null;
      missing = null;
    }

    return {
      bindFill: bindFill,
      fetchAired: fetchAired,
      paintAirBadge: paintAirBadge,
      liveTick: liveTick,
      dispose: dispose
    };
  }
  return { create: create };
};
