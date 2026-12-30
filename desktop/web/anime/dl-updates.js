/** 动画库子模块：dl-updates.js（从 anime.js 拆分）。 */
window.MHANIME_DL = function (C) {
  'use strict';

  /* ---- 站外资料：详情页里三颗「去外面看这一部」的入口 ----
 ★ 原来直接拼的是**搜索结果页**，他要求点开就是
     这一部的详情页；中间那两个（AniList / MyAnimeList）他不要，换成 IMDb。
     现在名字交给后端 `anime.site_url()` 换成对方的 subject id / tt id / 条目名，
     换不到才退回搜索页，并且回 `exact:false` —— 这里如实说一句，不装成直达。
     ⚠ 别用 `<a target="_blank">`：在 WebView2 里那会把应用自己的窗口导航走，
       只能让宿主用系统浏览器开（/api/openurl）。 */
  var SITES = [
    { key: 'bangumi', label: 'Bangumi' },
    { key: 'imdb', label: 'IMDb' },
    { key: 'moegirl', label: '萌娘百科' },
  ];

  function openUrl(url) {
    openExternal(url);
  }

  /** 点站外入口。`known` = 列表 payload 里已经换好的地址（扫描时后台算的）——
     有就直接开，**不查、不等**；只有缓存缺这一家（新番刚扫进来）才现查一次。 */
  function openSite(kind, name, btn, known) {
    if (known) { openUrl(known); return; }
    var old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '查找中…'; }
    function done() { if (btn) { btn.disabled = false; btn.textContent = old; } }
    post('/api/anime/site', { site: kind, name: String(name || '') })
      .then(function (r) {
        if (!r || !r.ok || !r.url) throw new Error((r && r.error) || '没找到这一部');
        if (!r.exact) toast('没对上条目，给的是「' + (old || kind) + '」的搜索结果', 3600);
        return post('/api/openurl', { url: r.url });
      })
      .then(function (r2) {
        if (!r2 || !r2.ok) throw new Error((r2 && r2.error) || '打不开');
      })
      .catch(function (e) { toast('打不开：' + ((e && e.message) || e)); })
      .then(done, done);
  }

  /* ---------------------------------------------------------------- 找资源
      第 5 点（几轮修订后的定稿）：
       · 「我只要下载到了就行」—— 不再绕 IDM（IDM 根本不吃 BT），磁力/种子直接进下载引擎；
       · 落点不再询问：后端只认主目录（`animeRoot`，空 = 安装目录\\download）；
       · 「基本都是外传和电影，正剧都不知道在哪」—— 类型识别 + 正片优先 + 类型筛选；
       · 「完全没有分类功能，分辨率、汉化组、来源」—— 四个筛选维度，全在前端做
         （后端只负责把两个源捞回来，别在那边塞业务规则）。
  */


  /** 标题 → 合法文件名（Windows 不允许的字符换 _）。 */
  function safeName(t) {
    var s = String(t || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
    return (s || 'resource').slice(0, 120);
  }

  /** 补齐缺集：后端按番名四源搜一遍，选质量最高的单集 / 整季合集，
      **直接下进本番目录**（「限定其为直接下载并进入剧集中，
      而非在线视频入库」）。不打开播放器，下完就出现在剧集列表里。 */
  var WATCH_KEY = 'anidl_watch_v1';
  var WATCH_TTL = 6 * 3600 * 1000;       // 陈旧（>6h）watch 启动即清
  var WATCH_MAX = 30 * 60 * 1000;        // 单个 watch 最长跟踪 30 分钟
  var SCAN_THROTTLE_MS = 10000;          // 同一目录 scan 10s 内只发一次（被节流时记账补发，不丢）
  var SCAN_RETRY_MS = 3000;              // 完成收尾：与上一次 scan 至少隔 3s 才再发（会话内连点补齐，别被 10s 节流吞掉）
  var FINISH_SCAN_MIN_MS = 3000;
  function lsGet(k) {
    try { return (typeof localStorage !== 'undefined') ? localStorage.getItem(k) : null; }
    catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, v); } catch (e) { /* 隐私模式 */ }
  }
  function loadWatch() {
    var raw = lsGet(WATCH_KEY);
    if (!raw) return {};
    var obj;
    try { obj = JSON.parse(raw); } catch (e) { return {}; }
    if (!obj || typeof obj !== 'object') return {};
    var out = {}, now = Date.now(), dropped = false;
    Object.keys(obj).forEach(function (h) {
      var it = obj[h];
      if (!it || it.kind !== 'fill' || it.done) { dropped = true; return; }
      if (!(Number(it.ts) > 0) || now - Number(it.ts) > WATCH_TTL) { dropped = true; return; }
      out[h] = it;
    });
    if (dropped) lsSet(WATCH_KEY, JSON.stringify(out));
    return out;
  }
  function saveWatch() {
    var w = (window.ANIDL && window.ANIDL._watched) || {};
    var out = {};
    Object.keys(w).forEach(function (h) {
      var it = w[h];
      if (it && it.kind === 'fill' && !it.done) out[h] = it;
    });
    lsSet(WATCH_KEY, JSON.stringify(out));
  }
  window.__ANIDL_LOAD_WATCH = loadWatch;
  function watchDir(it) {
    return String((it && it.dir) || (it && it.sdir) || '').trim();
  }
  function normPath(p) {
    return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  function pathMatches(t, dir) {
    var d = normPath(dir), p = normPath(t && t.path), c = normPath(t && t.content_path);
    if (!d) return false;
    return p === d || p.indexOf(d + '\\') === 0
      || c === d || c.indexOf(d + '\\') === 0;
  }
  function taskDone(t) {
    if (t.done === true) return true;
    if (t.done === undefined || t.done === null || t.done === false) {
      return t.done !== false && Number(t.progress) >= 0.999;
    }
    return false;
  }
  function taskErr(t) {
    var st = String((t && t.state) || '').toLowerCase();
    return st === 'error' || st === 'errored' || st === 'failed' || !!t.error;
  }
  function scanDir(dir, why, opts) {
    dir = String(dir || '');
    if (!dir) return Promise.resolve({ ok: false });
    var sc = window.ANIDL._scanAt = window.ANIDL._scanAt || {};
    var key = normPath(dir);
    var gap = opts && typeof opts.minGap === 'number' ? Math.max(opts.minGap, SCAN_RETRY_MS) : SCAN_THROTTLE_MS;
    var now = Date.now();
    var last = sc[key] || 0;
    if (!(opts && opts.force) && now - last < gap) {
      /* 节流窗口内不直接丢：记一笔，到点补发一次（同一目录多 hash 同轮完成只补一次） */
      if (!(opts && opts.skipPending)) {
        var pd = window.ANIDL._scanPending = window.ANIDL._scanPending || {};
        if (!pd[key]) {
          pd[key] = setTimeout(function () {
            delete pd[key];
            scanDir(dir, why, { force: true });
          }, gap - (now - last) + 20);
          if (pd[key] && pd[key].unref) pd[key].unref();
        }
      }
      return Promise.resolve({ ok: true, throttled: true });
    }
    sc[key] = now;
    return post('/api/anime/scan', { roots: [dir], why: why || '补齐对账' })
      .catch(function () { return { ok: false }; });
  }
  function addWatch(hashes, dir, eps) {
    var w = window.ANIDL._watched = window.ANIDL._watched || {};
    var now = Date.now(), any = false;
    (hashes || []).forEach(function (h) {
      if (!h) return;
      w[h] = { kind: 'fill', done: false, dir: dir || '', eps: eps || [], ts: now };
      any = true;
    });
    saveWatch();
    return any;
  }
  function fillMissing(name, dir, miss, cb) {
    post('/api/anime/fill', { name: name, dir: dir, eps: miss }).then(function (r) {
      var hashes = (r && Array.isArray(r.hashes) && r.hashes.length)
        ? r.hashes.slice()
        : (r && r.hash ? [r.hash] : []);
      hashes = hashes.filter(function (h) { return !!h; });
      var existing = (r && Array.isArray(r.existing)) ? r.existing.slice() : [];
      var got = (r && r.added) || 0;
      var ok = !!(r && r.ok);
      cb({ ok: ok, got: got, no: (r && r.no) || [], existing: existing,
           hashes: hashes, dir: dir, eps: miss || [],
           error: (r && r.error) || '' });
      if (ok && hashes.length) {
        /* 补集的全部 hash 都进 watch：下完才知道该刷新详情（在线播放那条只点亮入库） */
        addWatch(hashes, dir, miss);
        startWatch();
      }
      if (ok && existing.length > 0) {
        /* 磁盘已有跳过：直接对该目录扫一次对账本地已有集 */
        scanDir(dir, '补齐对账本地已有集').then(function () {
          try { C.refreshDetail && C.refreshDetail(); } catch (e) { /* 未开卡 */ }
        });
      }
      if (ok && !hashes.length && !got && existing.length > 0) {
        /* 没有新增下载任务：不需要 2s 永久 watch，延迟一拍拉刷新让扫描结果进详情 */
        setTimeout(function () {
          window.ANIDL._at = 0;
          pollDl();
          try { C.refreshDetail && C.refreshDetail(); } catch (e) { /* 未开卡 */ }
        }, 2500);
      } else if (ok) {
        pollDl();
      }
    }).catch(function (e) { cb({ ok: false, got: 0, no: [], existing: [], hashes: [], dir: dir, eps: miss || [], error: (e && e.message) || String(e) }); });
  }
  function hhashes_has(a) { return !!(a && a.length); }

  /** 一键追当季：本周在播 ∩ 本地已有番，老番不在内。 */
  function openUpdates() {
    /* 单实例：追更层已经开着就不再叠一层（连点也只会有一个）。 */
    if (document.querySelector('.modal.updpick')) return;
    var wrap = document.createElement('div');
    wrap.className = 'modal updpick';
    wrap.innerHTML = '<div class="modalbox"><div class="mhead"><b>追更 · 当季新番</b>'
      + ICON.btn('close', '关闭（Esc）', 'data-x="close"') + '</div>'
      + '<div class="mbody"><div class="afload">' + dotsHtml() + '<em>正在对放送表…</em></div></div></div>';
    document.body.appendChild(wrap);
    var body = wrap.querySelector('.mbody');
    var escPop = C.escPush(function () { close(); });
    function close() {
      escPop();
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    wrap.querySelector('[data-x="close"]').onclick = close;
    wrap.addEventListener('click', function (ev) { if (ev.target === wrap) close(); });

    function paint(r) {
      var list = (r && r.items) || [];
      if (!list.length) { body.innerHTML = '<p class="afhint">当季在播的番里，本地没有需要补的。</p>'; return; }
      body.innerHTML = '<div class="tphint">只列本周在播、本地已有的番；老番不算。'
        + '「补缺集」= 按顺序下载到本番目录，下完自动进剧集列表（不打开播放器）。'
        + '集数按 Bangumi 每集放送日期算，BT 资源以字幕组发布为准，可能晚几天。</div>'
        + '<div class="uplist">' + list.map(function (x, i) {
          return '<div class="uprow"><div><b>' + esc(x.name) + '</b><span>'
            + esc(x.weekday) + ' · 已放送 ' + (x.aired || '?') + ' 集 · 本地 ' + x.have + ' 集'
            + (x.missing.length ? ' · 缺 ' + x.missing.length + ' 集' : ' · 本地已齐') + '</span></div>'
            + (x.missing.length ? '<button class="ghost small" type="button" data-up="' + i
               + '">补缺集</button>' : '') + '</div>';
        }).join('') + '</div>';
      /* 打开追更窗口立刻为缺集番预热代理与五源 RSS，点「补缺集」时减少等待。 */
      list.forEach(function (x) {
        if (x && x.name && x.missing && x.missing.length) {
          post('/api/anime/fill/warm', { name: x.name }).catch(function () { });
        }
      });
      body.querySelectorAll('[data-up]').forEach(function (b) {
        b.onclick = function () {
          var x = list[Number(b.getAttribute('data-up'))];
          b.disabled = true; b.textContent = '找资源中…';
          var stepT = setTimeout(function () {
            if (b.disabled) b.textContent = '拉取种子…';
          }, 1800);
          toast('正在为「' + x.name + '」匹配 BT 源…', 3200);
          post('/api/anime/fill',
               { name: x.name, eps: x.missing, dir: x.dir || '' }).then(function (res) {
            clearTimeout(stepT);
            if (!res || !res.ok) {
              b.disabled = false; b.textContent = '重试补缺';
              toast('没补成：' + ((res && res.error) || '未知原因'), 5400);
              var row = b.closest ? b.closest('.uprow') : null;
              if (row && !row.querySelector('[data-upfind]')) {
                var fb = document.createElement('button');
                fb.type = 'button';
                fb.className = 'ghost small';
                fb.setAttribute('data-upfind', '1');
                fb.textContent = '手动选源';
                fb.onclick = function () { close(); C.openFinder(x.name, 'dl'); };
                row.appendChild(fb);
              }
              return;
            }
            b.textContent = '已开始补 ' + res.added + ' 集';
            toast('已开始补 ' + res.added + ' 集，下好自动进剧集'
              + (res.no && res.no.length ? '；没找到 ' + res.no.length + ' 集' : ''), 5200);
            if (res.hash) {
              window.ANIDL._watched = window.ANIDL._watched || {};
              window.ANIDL._watched[res.hash] = { kind: 'fill', done: false };
              startWatch();
            }
            pollDl();
            if (list.filter(function (it) { return it.missing && it.missing.length; }).length <= 1) {
              close();
            }
          }).catch(function (e) {
            clearTimeout(stepT);
            b.disabled = false; b.textContent = '重试补缺';
            toast('没补成：' + ((e && e.message) || e), 5200);
          });
        };
      });
    }
    /* 先看当天缓存（软件启动时已经在后台算过）；还在算就等一会儿再问。 */
    function pull(tries) {
      /* 5 秒没回就当“还在后台算”，换文案继续等 —— 不能一直停在初始加载态。 */
      var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = ac ? setTimeout(function () { ac.abort(); }, 5000) : 0;
      var req = ac
        ? fetch('/api/anime/updates', { signal: ac.signal }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          })
        : api('/api/anime/updates');
      req.then(function (r) {
        if (timer) clearTimeout(timer);
        if (r && r.pending) {
          if (tries > 0) {
            body.innerHTML = '<div class="afload">' + dotsHtml() + '<em>正在后台取放送表…</em></div>';
            setTimeout(function () { if (wrap.parentNode) pull(tries - 1); }, 1500);
            return;
          }
          body.innerHTML = '<p class="afhint">放送表还在后台取，过一会儿再开这个窗口。</p>';
          return;
        }
        paint(r);
      }).catch(function (e) {
        if (timer) clearTimeout(timer);
        if (tries > 0) {
          body.innerHTML = '<div class="afload">' + dotsHtml() + '<em>还在等放送表…（后台在算）</em></div>';
          setTimeout(function () { if (wrap.parentNode) pull(tries - 1); }, 2000);
          return;
        }
        body.innerHTML = '<div class="afhint">取不到放送表：' + esc(String((e && e.message) || e))
          + '<br><button class="ghost small" type="button" data-airretry>重试</button></div>';
        var rb = body.querySelector('[data-airretry]');
        if (rb) rb.onclick = function () {
          rb.disabled = true;
          body.innerHTML = '<div class="afload">' + dotsHtml() + '<em>正在重新取放送表…</em></div>';
          pull(10);
        };
      });
    }
    pull(10);
  }

  /** 下载入队成功后立刻打开下载整页并拉一次任务。 */
  function afterDl(r, tail) {
    toast('已交给下载引擎' + (tail || '') + (r && r.autoFolder ? '，放进 ' + r.dir : ''), 4200);
    try { if (window.MHDLPAGE) window.MHDLPAGE.open(); } catch (e) { /* 未加载 */ }
    try {
      if (window.ANIDL) { window.ANIDL._at = 0; window.ANIDL.poll(); }
    } catch (e) { /* 未加载 */ }
  }

  /** ★ 种子内选集（「bt 是能自己在里面选的懂吗…整列表让我选择」）。
：去掉所有勾选框，选中就是一层 accent 遮罩；按住左键划过去批量选/取消。
      下载按钮**一律先进这里**：种子内文件数由资源决定，整包下等于替用户做了决定。
      只有磁力的资源同样能选 —— 后端 peek 会用引擎把元信息取回来再列文件。 */
  function openTorrentPick(it) {
    /* 单实例：连点三次以前会叠三层一模一样的弹层，各自再发一次 peek，
       结果最上面那层要等最久才出文件列表（「点了三次后一会才有反应」）。 */
    var live = document.querySelector('.modal.torpick');
    if (live) {
      live.classList.remove('flash');
      void live.offsetWidth;          // 强制重排，动画才会重播
      live.classList.add('flash');
      return;
    }
    var src = it.torrent || it.magnet || '';
    var wrap = document.createElement('div');
    wrap.className = 'modal torpick';
    wrap.innerHTML = '<div class="modalbox"><div class="mhead"><b>选择要下载的集'
      + (C.lastSearch() ? '<span class="tpsub"> · ' + esc(C.lastSearch()) + '</span>' : '')
      + '</b>'
      + ICON.btn('close', '关闭（Esc）', 'data-x="close"') + '</div>'
      + '<div class="mbody"><div class="afload">' + dotsHtml() + '<em>'
      + (it.torrent ? '正在读种子…' : '正在用磁力取文件列表（要等 DHT 回话）…')
      + '</em><i class="tpskip">不想等可以点右下角「先整包下」</i></div></div>'
      + '<div class="mfoot"><span class="tpstat"></span><span class="andfootacts">'
      /* 读文件列表要等 DHT（冷门种能等 45 秒）。以前只能干等；现在给一条
         「不选集、立刻下整包」的出口 —— 想先下起来的用户不用被选集卡住。 */
      + '<button class="ghost small" type="button" data-x="raw">先整包下</button>'
      + '<button class="ghost small" type="button" data-x="none">全不选</button>'
      + '<button class="ghost small" type="button" data-x="all">全选</button>'
      + '<button class="primary small" type="button" data-x="go">下载选中</button>'
      + '</span></div></div>';
    document.body.appendChild(wrap);
    var body = wrap.querySelector('.mbody'), stat = wrap.querySelector('.tpstat'), doc = null;
    var goBtn = wrap.querySelector('[data-x="go"]');
    var rawBtn = wrap.querySelector('.mfoot [data-x="raw"]');
    var escPop = C.escPush(function () { close(); });
    function close() {
      escPop();
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    wrap.querySelector('[data-x="close"]').onclick = close;
    wrap.addEventListener('click', function (ev) { if (ev.target === wrap) close(); });

    /** 按下「真正开始下载」之后**先给反馈**：开抽屉 + 拉两次任务，再去等后端。
     *
     *  以前是 `post(...).then(开抽屉)` —— 引擎加种（尤其磁力要取元信息）那 1~2
     *  秒里界面一动不动，用户以为没点上，又点了几次。现在弹层立刻关、抽屉立刻
     *  出来，任务回来后自己出现在列表里；失败再弹错误。
     */
    function dlBegin() {
      try { if (window.MHDLPAGE) window.MHDLPAGE.open(); } catch (e) { /* 未加载 */ }
      function kick() {
        try {
          if (window.ANIDL) { window.ANIDL._at = 0; window.ANIDL.poll(); }
        } catch (e) { /* 未加载 */ }
      }
      kick();
      setTimeout(kick, 900);           // 加种通常在 1 秒内完成，补一次就能看到
    }

    /** 读不到文件列表时的唯一退路：整包下。写清楚了才不算骗人。 */
    function rawDownload() {
      close();
      dlBegin();
      toast('正在加入下载（整包）…', 1800);
      post('/api/anime/dl', { links: [src], series: C.lastSearch() })
        .then(function (r) {
          if (r && r.ok) afterDl(r, '（整包）');
          else toast('下载没起来：' + ((r && r.error) || '未知原因'), 4500);
        }).catch(function (e) { toast('下载没起来：' + ((e && e.message) || e), 4500); });
    }

    function isOn(el) { return el.classList.contains('sel'); }
    function setOn(el, on) {
      el.classList.toggle('sel', on);
      var all = body.querySelectorAll('.tpfile');
      var got = body.querySelectorAll('.tpfile.sel');
      stat.textContent = '已选 ' + got.length + ' / ' + all.length + ' 个视频';
      if (goBtn) goBtn.textContent = got.length
        ? ('下载选中的 ' + got.length + ' 集') : '下载选中';
    }
    C.wireBrush(body, '.tpfile', isOn, setOn);
    wrap.querySelector('[data-x="all"]').onclick = function () {
      body.querySelectorAll('.tpfile').forEach(function (x) { setOn(x, true); });
    };
    wrap.querySelector('[data-x="none"]').onclick = function () {
      body.querySelectorAll('.tpfile').forEach(function (x) { setOn(x, false); });
    };

    post('/api/anime/torrent/peek', { url: src }).then(function (r) {
      if (!r || !r.ok) {
        body.innerHTML = '<p class="afhint">' + esc((r && r.error) || '读不了种子') + '</p>'
          + '<p class="afhint">这里必须知道种子里面有哪些文件才能让你挑。'
          + '磁力要靠 DHT 把元信息取回来，冷门种可能一直等不到回话。</p>'
          + '<div class="tpfallback"><button class="ghost small" type="button" data-x="raw">'
          + '整包下载（不选集）</button></div>';
        var rb = body.querySelector('[data-x="raw"]');
        if (rb) rb.onclick = rawDownload;
        if (goBtn) goBtn.disabled = true;
        return;
      }
      doc = r;
      if (rawBtn) rawBtn.hidden = true;
      body.innerHTML = '<div class="tphint">点一下切换，按住左键划过去可批量选 / 取消。'
        + '非视频文件已排除。<b>选好之后点右下角「下载选中的 N 集」才会开始下载。</b></div>'
        + '<div class="tplist">'
        + r.files.map(function (f) {
          return '<div class="tpfile sel" data-i="' + f.index + '">'
            + '<span class="tpep">' + (f.ep ? 'E' + (f.ep < 10 ? '0' : '') + f.ep : '未标集') + '</span>'
            + '<span class="tpname">' + esc(f.name) + '</span>'
            + '<span class="tpsize">' + fmtBytes(f.size) + '</span></div>';
        }).join('') + '</div>';
      stat.textContent = '已选 ' + r.files.length + ' / ' + r.files.length + ' 个视频';
      if (goBtn) goBtn.textContent = '下载选中的 ' + r.files.length + ' 集';
    }).catch(function (e) {
      body.innerHTML = '<p class="afhint">读不了种子：' + esc((e && e.message) || e) + '</p>';
      if (goBtn) goBtn.disabled = true;
    });

    wrap.querySelector('[data-x="go"]').onclick = function () {
      if (!doc) { toast('文件列表还没读到'); return; }
      var chosen = Array.prototype.slice.call(body.querySelectorAll('.tpfile.sel'))
        .map(function (x) { return Number(x.getAttribute('data-i')); })
        // 后端只认整数下标：NaN 被过滤掉就等于"没选集"，引擎会整包下
        .filter(function (n) { return isFinite(n); });
      if (!chosen.length) { toast('一个都没选'); return; }
      close();
      dlBegin();
      toast('正在加入下载…', 1800);
      post('/api/anime/dl', { links: [src], series: C.lastSearch(),
                             hash: doc.hash, total: doc.total, select: chosen })
        .then(function (r2) {
          if (r2 && r2.ok) afterDl(r2, '，只下选中的 ' + chosen.length + ' 个文件');
          else toast('下载没起来：' + ((r2 && r2.error) || '未知原因'), 4500);
        }).catch(function (e) { toast('下载没起来：' + ((e && e.message) || e), 4500); });
    };
  }

  /* ---------------- 下载任务（队列球面板读这个） ---------------- */
  window.ANIDL = window.ANIDL || { items: [], running: false, _at: 0, poll: pollDl };
  /* 队列里删掉任务后，让动画页重拉一次（否则「下载中」卡片还挂着） */
  window.ANI_RELOAD = C.load;
  var WATCH = null;
  /* 对外暴露 watch 状态与启动恢复（队列球/测试用） */
  function watchApi() {
    return {
      hashes: function (dir) {
        var w = (window.ANIDL && window.ANIDL._watched) || {};
        return Object.keys(w).filter(function (h) {
          return w[h] && !w[h].done && (!dir || normPath(watchDir(w[h])) === normPath(dir));
        });
      },
      active: hasActiveWatch,
      dirs: function () {
        var w = (window.ANIDL && window.ANIDL._watched) || {};
        return Object.keys(w).map(function (h) { return watchDir(w[h]); }).filter(Boolean);
      }
    };
  }
  window.ANIDL_WATCH = watchApi;
  function hasActiveWatch() {
    var w = (window.ANIDL && window.ANIDL._watched) || {};
    return Object.keys(w).some(function (h) { return w[h] && !w[h].done; });
  }
  function stopWatch() { if (WATCH) { clearInterval(WATCH); WATCH = null; } }
  function startWatch() {
    if (!hasActiveWatch()) { stopWatch(); return; }
    if (WATCH) return;
    WATCH = setInterval(function () {
      if (typeof document !== 'undefined' && document.hidden) return;
      window.ANIDL._at = 0;            // 别被 pollDl 自己的 2.5 秒节流挡掉
      pollDl();
      if (!hasActiveWatch()) stopWatch();
    }, 2000);
  }
  /* 启动恢复：从 localStorage 取回未完成的 fill watch（老事故：关软件后 _watched 丢失、
     下载卡 99% 永不收尾）。超过 6 小时的陈旧项已由 loadWatch 清理。 */
  function restoreWatch() {
    var saved = loadWatch();
    var w = window.ANIDL._watched = window.ANIDL._watched || {};
    var any = false;
    Object.keys(saved).forEach(function (h) {
      if (!w[h]) { w[h] = saved[h]; any = true; }
    });
    if (any) startWatch();
  }
  window.ANIDL_RESTORE = restoreWatch;
  /** 对一个 watched 目录收尾：节流 scan + 清掉关联 watch + 刷新详情。 */
  function finishWatchDir(dir, why, keys, removeAll) {
    keys.forEach(function (h) {
      var it = (window.ANIDL._watched || {})[h];
      if (!it) return;
      if (removeAll) delete window.ANIDL._watched[h];
      else it.done = true;
    });
    saveWatch();
    /* 完成收尾：scan 至少隔 3s 才发（不足则到点补发，不丢），再让列表/详情读到扫描结果 */
    scanDir(dir, why, { minGap: FINISH_SCAN_MIN_MS }).then(function () {
      var tl = setTimeout(function () {
        try { (C.load || load)(); } catch (e) { /* 未加载 */ }
        try { if (C.refreshDetail) C.refreshDetail(); } catch (e) { /* 未开卡 */ }
      }, 700);
      if (tl && tl.unref) tl.unref();
    });
    try { if (C.refreshDetail) C.refreshDetail(); } catch (e) { /* 未开卡 */ }
  }
  function pollDl() {
    var now = Date.now();
    if (now - (window.ANIDL._at || 0) < 2500) return;
    window.ANIDL._at = now;
    api('/api/anime/dl/list').then(function (r) {
      var items = (r && r.items) || [];
      window.ANIDL.items = items;
      window.ANIDL.running = items.some(function (t) {
        return !t.done && t.state !== 'error' && t.progress < 1;
      });
      C.syncPending();
      /* 下完了要出声 + 只把这一部登记进库（**不扫全库**）。
         提示只看一件事：**这次会话里有没有看着它从没完成变成完成**。
         · 启动后第一份「引擎正常」的任务列表 = 从盘上恢复的旧任务，一律静默收编。
           ⚠ 不能只收编"首帧就已经 done"的：旧任务恢复后还在校验文件
           （state=initializing、done=false），几秒后才变 done ——
           以前每次启动都把同一部当成新任务再弹一次「下好了」就是这么来的。
         · 之后才出现的新任务（用户这次加的）先记 run，完成时才提示。 */
      var seen = window.ANIDL._taskState = window.ANIDL._taskState || {};
      var boot = false;
      // 引擎未启动返回的占位空列表（engineStarted:false）不算首拍，保留 boot 收编给首次真实列表
          // 引擎未启动返回的占位空列表（engineStarted:false）不算首拍，保留 boot 收编给首次真实列表
      if (!window.ANIDL._taskSeeded && r && r.ok !== false && r.engineStarted !== false) {
        window.ANIDL._taskSeeded = true;
        boot = true;
      }
      var watchedNow = window.ANIDL._watched = window.ANIDL._watched || {};
      items.forEach(function (t) {
        var prev = seen[t.hash];
        /* 从 localStorage 恢复的补集 watch：该 hash 首次拉到已 done 也要出声/收尾（下方 watch 循环负责 scan+清 watch），
           不因 boot 收编被静默跳过；非 _watched 的普通任务 boot 仍只登记不弹 toast。 */
        if (boot) {
          if (!watchedNow[t.hash] || seen[t.hash]) { seen[t.hash] = t.done ? 'done' : 'known'; return; }
        }
        if (!t.done) { if (prev !== 'known' || boot) seen[t.hash] = 'run'; return; }
        if (prev === 'done') { seen[t.hash] = 'done'; return; }
        seen[t.hash] = 'done';
        toast('《' + (t.name || '下载任务') + '》下好了', 4200);
        if (!t.path) return;
        post('/api/anime/scan', { roots: [t.path], why: '下载完成' })
          .then(function () { setTimeout(load, 700); })
          .catch(function () { /* 登记失败不影响播放/文件 */ });
      });
      /* 下载中的卡片下完了 → 重新拉一次列表，让它从「下载中」变成真剧集。 */
      var pdone = window.ANIDL._pendDone = window.ANIDL._pendDone || {};
      items.forEach(function (t) {
        if (!t.done || pdone[t.hash]) return;
        var bo = C.body || (typeof body !== 'undefined' ? body : null);
        if (!bo || !bo.querySelector('[data-qbh="' + t.hash + '"]')) return;
        pdone[t.hash] = 1;
        setTimeout(load, 800);
      });
      /* 补的集落在**本番目录**里 → 下完直接并进剧集（老在线播放那套缓存/入库已删：
 在线看只走 AGE 源站，下载引擎只负责补缺集下载）。 */
      var watched = window.ANIDL._watched = window.ANIDL._watched || {};
      var now2 = Date.now();
      var byHash = {};
      items.forEach(function (t) { if (t && t.hash) byHash[t.hash] = t; });
      var dirToKeys = {};   // dir -> { keys:[], err, finished }
      Object.keys(watched).forEach(function (h) {
        var w = watched[h];
        if (!w || w.kind !== 'fill' || w.done) return;
        var d = watchDir(w);
        if (!d) { delete watched[h]; return; }
        var g = dirToKeys[d] = dirToKeys[d] || { keys: [], err: null, finished: false };
        g.keys.push(h);
        var t = byHash[h];
        if (!t) {
          /* hash 没对上：找该目录下的任务（后端 hash 复用 / 重启后 hash 变化） */
          var alt = items.filter(function (x) { return pathMatches(x, d); });
          t = alt.filter(function (x) { return taskErr(x); })[0] || alt[0] || null;
        }
        if (t && taskErr(t)) { if (!g.err) g.err = t; g.finished = true; return; }
        if (t && taskDone(t)) { g.finished = true; return; }
        if (!t) {
          /* 任务已不在列表（完成清理/移除）：距登记超过一次轮询时间即视为收尾 */
          if (now2 - (Number(w.ts) || 0) > 2500) g.finished = true;
        }
        if (now2 - (Number(w.ts) || 0) > WATCH_MAX) g.finished = true;
      });
      var mutated = false;
      Object.keys(dirToKeys).forEach(function (d) {
        var g = dirToKeys[d];
        if (!g.finished) return;
        if (g.err) {
          /* error 态：清 watch + 提示一次（每个 hash 只提示一次），不永远轮询 */
          var once = window.ANIDL._errToast = window.ANIDL._errToast || {};
          g.keys.forEach(function (h) {
            if (!once[h]) {
              once[h] = 1;
              var em = (g.err.error && String(g.err.error)) || (g.err.name ? String(g.err.name) : '下载失败');
              var buf = (g.err && g.err.error && '：' + g.err.error) || '';
      toast('补的集下载出错' + buf + '，可稍后重试补齐', 5200);
    }
            delete watched[h];
          });
          mutated = true;
          return;
        }
        finishWatchDir(d, '下载完成', g.keys, true);
        mutated = true;
      });
      if (mutated) saveWatch();
      if (!hasActiveWatch()) stopWatch();
    }).catch(function () { /* 引擎还没起来：静默，别拿 toast 骚扰 */ });
  }

  var __seenDirKeys = {};
  function syncDirKeys(w) {
    Object.keys(w).forEach(function (h) {
      var it = w[h];
      if (!it || it.kind !== 'fill' || it.done) return;
      var d = watchDir(it);
      if (d) __seenDirKeys[d] = 1;
    });
  }
  function loadWatchDirs() { return __seenDirKeys; }

  /* boot：在任何第一次 pollDl 之前恢复持久化 watch，并保证 startWatch 跑起来 */
  function restoreAtBoot() {
    window.ANIDL = window.ANIDL || {};
    window.ANIDL._watched = window.ANIDL._watched || {};
    var saved = {};
    try { saved = loadWatch(); } catch (e) { saved = {}; }
    var w = window.ANIDL._watched;
    var any = false;
    Object.keys(saved).forEach(function (h) {
      if (!w[h]) { w[h] = saved[h]; any = true; }
    });
    /* 首次 poll 之前要保证 hash 对应的 dir 已记录（持久化项自带 dir） */
    syncDirKeys(w);
    if (any) startWatch();
    return saved;
  }
  var restored = restoreAtBoot();
  if (restored && window.ANIDL && !window.ANIDL._watched) window.ANIDL._watched = restored;
  window.ANIDL_RESTORE_BOOT = restoreAtBoot;

  return {
    SITES: SITES,
    openUrl: openUrl,
    openSite: openSite,
    safeName: safeName,
    fillMissing: fillMissing,
    openUpdates: openUpdates,
    afterDl: afterDl,
    openTorrentPick: openTorrentPick,
    startWatch: startWatch,
    pollDl: pollDl,
    _watch: {
      load: loadWatch,
      save: saveWatch,
      hashes: function (dir) {
        var w = (window.ANIDL && window.ANIDL._watched) || {};
        return Object.keys(w).filter(function (h) {
          return w[h] && !w[h].done && (!dir || normPath(watchDir(w[h])) === normPath(dir));
        });
      },
      active: function () { return hasActiveWatch(); },
      restore: restoreAtBoot
    }
  };
};
