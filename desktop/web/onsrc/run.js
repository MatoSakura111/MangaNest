/** 在线看子模块：run.js（从 anime-onsrc.js 拆分）：面板行为 / 加载集数 / 存进动画库 / 全死恢复。 */
window.MH_ONSRC_RUN = function (OS) {
  'use strict';
  var ctx = OS.ctx, esc = OS.esc, post = OS.post, toast = OS.toast, api = OS.api;
  var reloadList = OS.reloadList;
  var onsrcCover = OS.onsrcCover, osFacts = OS.osFacts, osEpN = OS.osEpN;
  var osDots = OS.osDots, onsrcEmpty = OS.onsrcEmpty, onsrcEmptyHide = OS.onsrcEmptyHide;
  var onsrcPaintLines = OS.onsrcPaintLines, onsrcPlayEp = OS.onsrcPlayEp;
  var onsrcProbeNext = OS.onsrcProbeNext, osProbeOf = OS.osProbeOf;
  var onsrcScrollToHead = OS.onsrcScrollToHead, srcLabelOf = OS.srcLabelOf;
  var isMovie = OS.isMovie, removeLocalAnime = OS.removeLocalAnime;
  var epNameFromLabel = typeof OS.epNameFromLabel === 'function'
    ? OS.epNameFromLabel
    : function (s) { return String(s || '').trim(); };

    /** 在线看那一页的**行为**：ui 已经建好（弹层或嵌入），close 由调用方给。 */
    function onsrcRun(ui, o, close) {
      var st = { lines: [], cur: 0, ep: 1, probe: {}, picked: false,
        halted: false, eps: [], have: {}, last: 0, epCtrl: null,
        scrollMoved: false,
        allEps: [], title: '', bgmNames: {},
 /* ★ /：这一部是从哪个源点进来的。搜索默认多家并行合并，返回里带 source；
           后面 detail / probe / play / warm 都带它，体检缓存按 source+sid 分开。
           recoverTried / recovering：线路全死时只自动跨源一次，且恢复期间不重复发。 */
        src: '', movie: false, recoverTried: false, recovering: false, onAllDead: null };
  /* Bangumi 条目 id（数字，>0）：面板打开后用它做「秒填元数据/集数」的本地缓存查询键。
     来源优先级：库卡 bgmSid / 面板补的 bgmNum → 面板身份 subject（prepare 里就是 Bangumi id）。
     绝不把在线源的字符串 sid 当 Bangumi id。 */
  function numBgm(x) {
    var cand = [x && x.bgmSid, x && x.bgmNum, x && x.subject];
    for (var i = 0; i < cand.length; i++) {
      var n = Number(cand[i]);
      if (isFinite(n) && n > 0) return n;
    }
    return 0;
  }
  var bgmSidNum = numBgm(o);
  /* 统一的标签渲染出口：由 setupPanelTags 注入，subject helper 回来时补画用。 */
  var tagsApi = null;
  /* 面板有效性守卫：面板已关（done）/ 已停（halted）/ 换了一次 load（my 过期）/
     DOM 已摘掉 —— 任一为真，晚到的异步响应一律丢弃，不许污染新面板。 */
  function aliveMy(my) {
    return !done && !st.halted && my === LOAD_SEQ
      && (!ui.wrap || ui.wrap.isConnected !== false);
  }
 /* ★ 搜索页那颗「存进动画库」。
         只写 data/anime_online.json，**一个字节都不落到动画库目录**；取消登记也只是
         把名单里那一条拿掉，不动任何本地文件。存了以后动画页就多一张卡（0 本地
         文件），点开是同一张详情页 —— 剧集 0 集 + 在线看那一页。
         「都是相同的卡，要是下载就是完整版，要是只是在线看就是没有
         任何本地文件纯纯一张卡」。 */
      function normTitle(s) {
        return String(s || '').replace(/[\s\u3000]/g, '')
          .replace(/[!！?？·・:：;；,，.。'"“”‘’~～\-—_/\\|（）()\[\]【】]/g, '')
          .toLowerCase();
      }
      function findInLibrary(title, subject) {
        var dataNow = (typeof ctx.data === 'function' ? ctx.data() : null) || {};
        var list = dataNow.series || [];
        var sub = String(subject || '').trim();
        var nt = normTitle(title);
        for (var i = 0; i < list.length; i++) {
          var s = list[i];
          if (!s) continue;
          if (sub && (String(s.bgmSid || s.bgmId || '') === sub || String(s.subject || '') === sub)) {
            return { kind: s.online ? 'online' : 'local', series: s };
          }
          if (nt && normTitle(s.name) === nt) {
            return { kind: s.online ? 'online' : 'local', series: s };
          }
        }
        return null;
      }
      var kept = false;
      var localLib = false;
      var localSeries = null;
      function paintKeep() {
        if (!ui.keepBtn) return;
        if (localLib) {
          ui.keepBtn.disabled = false;
          ui.keepBtn.classList.add('on');
          ui.keepBtn.textContent = '本地已有';
          ui.keepBtn.title = '点击选择仅删本地文件夹或整个卡全删';
          return;
        }
        ui.keepBtn.disabled = false;
        ui.keepBtn.classList.toggle('on', kept);
        ui.keepBtn.textContent = kept ? '已存进动画库' : '存进动画库';
        ui.keepBtn.title = kept
          ? '再点一下从动画库移出（本地文件一个都不动）'
          : '在动画库留一张卡 —— 没有本地文件，点开还是这一页';
      }
      if (ui.keepBtn) {
        var libHit = findInLibrary(o.title, o.subject);
        if (libHit && libHit.kind === 'local') {
          localLib = true;
          localSeries = libHit.series || null;
          paintKeep();
        } else {
          if (libHit && libHit.kind === 'online') kept = true;
          paintKeep();
          post('/api/anime/online/state', { name: o.title }).then(function (r) {
            if (done || localLib) return;
            /* 成功拿到 JSON：kept 以服务端真值为准（删卡/恢复后不会残留旧值）；
               只有请求失败/异常时才保留上面的本地列表回退。 */
            if (!r || typeof r.kept === 'undefined') return;
            kept = !!r.kept;
            paintKeep();
          }).catch(function () { /* 查不到就保留本地匹配结果 */ });
        }
        ui.keepBtn.onclick = function () {
          if (localLib) {
            var dir = (localSeries && localSeries.dir) || o.dir || '';
            if (!dir) { toast('未找到本地文件夹路径'); return; }
            ui.keepBtn.disabled = true;
            removeLocalAnime({
              title: o.title || (localSeries && localSeries.name) || '',
              dir: dir,
              sid: o.sid || (localSeries && localSeries.sid) || '',
              source: o.src || (localSeries && localSeries.source) || '',
              cover: o.cover || (localSeries && localSeries.cover) || '',
              year: o.year || (localSeries && localSeries.year) || '',
              kind: o.kind || (localSeries && localSeries.kind) || '',
              status: o.status || (localSeries && localSeries.status) || '',
              desc: o.desc || (localSeries && localSeries.desc) || '',
              eps: st.eps.length || Number((localSeries && localSeries.count) || 0)
            }).then(function (res) {
              ui.keepBtn.disabled = false;
              if (!res) return;
              localLib = false;
              localSeries = null;
              kept = !!res.kept;
              paintKeep();
              if (typeof o.onKeepChange === 'function') o.onKeepChange(kept, res);
              if (typeof o.onLocalRemoved === 'function') o.onLocalRemoved(res.mode);
            });
            return;
          }
          ui.keepBtn.disabled = true;
          post('/api/anime/online/keep', {
            name: o.title, sid: o.sid, source: o.src || '', cover: o.cover || '',
            year: o.year || '', kind: o.kind || '', status: o.status || '',
            desc: o.desc || '',
            eps: st.eps.length || Number(o.eps || 0), on: !kept
          }).then(function (r) {
            ui.keepBtn.disabled = false;
            if (!r || !r.ok) { toast('没存成：' + ((r && r.error) || '未知原因'), 4600); return; }
            kept = !!r.kept;
            paintKeep();
            toast(kept
              ? ('已存进动画库：' + (o.title || '') + '（没有本地文件，点开还是这一页）')
              : '已从动画库移出（本地文件一个都没动）', 4400);
            reloadList();
            if (typeof o.onKeepChange === 'function') o.onKeepChange(kept, r);
          }).catch(function (e) {
            ui.keepBtn.disabled = false;
            toast('没存成：' + ((e && e.message) || e), 4600);
          });
        };
      }
      var done = false;
      var descMO = null, descRO = null;
      var quit = function () {
        if (done) return;
        done = true;
        st.halted = true;
        if (descMO) { try { descMO.disconnect(); } catch (e) { } descMO = null; }
        if (descRO) { try { descRO.disconnect(); } catch (e) { } descRO = null; }
        if (st.epCtrl) { st.epCtrl.destroy(); st.epCtrl = null; }
        if (st.pfTimer) { clearTimeout(st.pfTimer); st.pfTimer = 0; }
        if (st.failT) { clearTimeout(st.failT); st.failT = 0; }
 /* ★ （「离开这个对应界面后这个小窗理应带着动画消失，
           然而并没有，导致好多次费劲地取消掉」）：换源浮窗挂在 body 上，面板关了
           它还在。退出这一页时把它一起收掉（详情/搜索两条路都走这里）。 */
        var ask = document.getElementById('osSwitchAsk');
        if (ask && ask.parentNode) ask.parentNode.removeChild(ask);
        close();
      };
      /** 卡片头部跟着数据换：番名 / 缩略图 / 简介。 */
      function paintHead() {
        if (ui.nameEl) ui.nameEl.textContent = o.label || o.title || '在线看';
        if (ui.covEl) {
          ui.covEl.className = 'oscov';
          ui.covEl.innerHTML = o.cover ? onsrcCover(o.cover) : '';
        }
        if (ui.descEl) {
          ui.descEl.textContent = o.desc || '';
          ui.descEl.hidden = !o.desc;
          setTimeout(syncDescBox, 0);   /* 简介换了：重新量一次能不能展开 */
        }
        if (ui.factsEl) ui.factsEl.innerHTML = osFacts(o, st.lines.length, st.eps.length);
      }
      /* 失败话要说清楚，还得给一条退路：源站偶尔抽风，重新取一次通常就好了。 */
      function sayBad(msg) {
        ui.msgEl.className = 'osmsgtxt bad';
        ui.msgEl.innerHTML = esc(msg) + ' <button class="ghost small" type="button"'
          + ' data-osretry="1">重试</button>';
        ui.epEl.innerHTML = '';
        onsrcEmpty(ui, '没拿到线路', '源站偶尔抽风，点上面「重试」；也可以换一部');
      }
      var LOAD_SEQ = 0;
      var RECOVER_SEQ = 0;
      /* ---------------- Bangumi 秒填（本地缓存，非阻塞） ----------------
         面板一打开就并行拉「元数据(subject)」与「集数(aired)」：
         · 在线 detail 还在途时，先用 Bangumi 的简介/标签/评分/集数把界面填满，
           用户点开即见完整剧集列表，而不是盯着骨架；
         · 任何异常都吞掉，绝不影响主加载（prepare/detail）；晚到响应靠 aliveMy 丢弃；
         · 真实在线线路一旦就位（st.lines 非空），晚到的 Bangumi 集数绝不覆盖。 */
      function applySubjectMeta(r) {
        if (!r || r.ok === false) return;
        if (r.tags && tagsApi && !o.tags) { o.tags = r.tags; tagsApi.set(r.tags); }
        var sc = Number(r.score || 0);
        if (sc > 0 && !(Number(o.score || 0) > 0)) { o.score = sc; paintCovScore(sc); }
        var metaHit = false;
        ['desc', 'year', 'kind'].forEach(function (k) {
          if (!o[k] && r[k]) { o[k] = String(r[k]); metaHit = true; }
        });
        if (metaHit) {
          if (typeof o.onMeta === 'function') {
            try { o.onMeta({ desc: o.desc || '', year: o.year || '', kind: o.kind || '', status: o.status || '' }); } catch (e) { }
          }
          paintHead();
        }
        if (r.cover && ui.covEl
          && (!o.cover || (ui.covEl.classList && !ui.covEl.classList.contains('ok')))) {
          o.cover = r.cover;
          ui.covEl.className = 'oscov';
          ui.covEl.innerHTML = onsrcCover(o.cover);
          paintCovScore(o.score || sc);
        }
      }
      function fetchMeta(my) {
        var body = { name: o.title };
        if (bgmSidNum > 0) body.sid = bgmSidNum;
        var p;
        try {
          if (window.MHANIMEMETA && typeof window.MHANIMEMETA.loadSubject === 'function') {
            p = window.MHANIMEMETA.loadSubject(o.title, bgmSidNum);
          } else {
            p = post('/api/anime/subject', body);
          }
        } catch (e) { return; }
        Promise.resolve(p).then(function (r) {
          if (!aliveMy(my)) return;
          applySubjectMeta(r);
        }).catch(function () { /* Bangumi 慢/断：标签简介先不显示，不影响播放 */ });
      }
      function fetchAired(my) {
        var body = { name: o.title, q: o.title, dir: o.dir || '', sid: bgmSidNum };
        var p;
        try {
          if (window.MHANIMEMETA && typeof window.MHANIMEMETA.loadAired === 'function') {
            p = window.MHANIMEMETA.loadAired(body);
          } else {
            p = api('/api/anime/aired?q=' + encodeURIComponent(o.title || '')
              + '&dir=' + encodeURIComponent(o.dir || '')
              + (bgmSidNum > 0 ? ('&sid=' + bgmSidNum) : ''));
          }
        } catch (e) { return; }
        Promise.resolve(p).then(function (r) {
          if (!aliveMy(my)) return;
          if (!r || r.ok === false || !r.eps || !r.eps.length) return;
          if (st.loadFailed) return;
          var bgmEps = r.eps.map(function (x) {
            return { no: Number(x.e), label: x.name || ('第' + x.e + '集'), date: x.date || '', bgm: true };
          }).filter(function (x) { return x.no > 0; });
          if (!bgmEps.length) return;
          /* Bangumi 真实集名单独留一份：即使在线线路先到，也可补源站只有集号的行 */
          var bgmNames = {};
          bgmEps.forEach(function (x) {
            var nm = epNameFromLabel(x.label);
            if (nm) bgmNames[x.no] = nm;
          });
          st.bgmNames = bgmNames;
          /* 防晚到覆盖：真实在线线路已经就位，Bangumi 的集数绝不能盖回去；
             仅当已就位集行缺真实集名时，用 Bangumi 集名补画。 */
          if (st.lines && st.lines.length) {
            var needName = false;
            for (var ni = 0; ni < st.eps.length; ni++) {
              var nep = st.eps[ni];
              if (nep && !epNameFromLabel(nep.label) && bgmNames[nep.no]) { needName = true; break; }
            }
            if (needName) onsrcPaintLines(ui, st, false);
            return;
          }
          st.movie = isMovie(o);
          if (st.movie && bgmEps.length > 1) bgmEps = [bgmEps[0]];
          st.eps = bgmEps;
          st.allEps = bgmEps;
          osEpN(ui, st.movie ? '1 部' : (st.eps.length + ' 集'));
          ui.msgEl.className = 'osmsgtxt busy';
          ui.msgEl.textContent = '正在匹配在线线路…';
          onsrcEmptyHide(ui);
          onsrcPaintLines(ui, st, false);
        }).catch(function () { /* 取不到 Bangumi 集数：维持骨架/在线加载即可 */ });
      }
      function load(sid, title, label) {
 /* ★ （「进去后换季度才刷新」「前三个仍然是蕾赛篇的内容」）：
           每次 load 领一个序号，**晚到的旧响应一律丢掉**。以前换季时两次请求并发，
           旧季度（蕾塞篇 / 6 集）的响应后到，就把新季度的线路和集数盖回去。 */
        var my = ++LOAD_SEQ;
        st.loading = true;
        st.loadFailed = false;
        o.sid = sid;
        if (title) o.title = title;
        if (label) o.label = label;
 /*：上面那条横带删掉后不再有独立标题节点，卡片里的 .osname 才是标题 */
        if (ui.nameEl) ui.nameEl.textContent = o.label || o.title || '在线看';
        if (ui.titleEl) ui.titleEl.textContent = o.label || o.title || '在线看';
        st.title = o.title || '';
        st.lines = [];
        st.cur = 0;
        st.picked = false;
        st.halted = false;
        st.allEps = [];
        st.bgmNames = {};
        st.src = o.src || '';
        st.probe = osProbeOf(st.src, sid);
        ui.msgEl.className = 'osmsgtxt';
        /* prepare 已经带回详情就先画，不再打一次源站；换季 / 重试才现取。
 prepare 可能只带回「选中的身份」（quick），没有 lines；
           这时必须走 detail，不能把空详情当成结果把集数画空。 */
        var pre = (o.detail && String(o.detail.sid) === String(sid)
          && o.detail.lines && o.detail.lines.length) ? o.detail : null;
        o.detail = null;
        /* 与主加载并行、不 await：元数据随时补齐；集数只有在「没有真实线路可用」时
           才去问 Bangumi（有 prepare 带回的 lines 就不必多打一趟 aired）。 */
        fetchMeta(my);
        if (!(pre && pre.lines && pre.lines.length)) fetchAired(my);
        if (!pre) {
 /*：这里只是去源站取**集数**（线路已经静默），别再写「取线路」误导。
：选集区先摆三点（以前是一块虚线「正在取线路…」，像页面坏了）。 */
          ui.msgEl.textContent = '正在准备…';
          ui.epEl.innerHTML = osDots(false);
        }
        onsrcEmptyHide(ui);
        var detailP = pre ? Promise.resolve(pre)
          : post('/api/anime/onsrc/detail', { sid: sid, source: st.src });
        function applyMeta(src) {
          if (!src) return false;
          var changed = false;
          ['desc', 'year', 'kind', 'status'].forEach(function (k) {
            if (!o[k] && src[k]) { o[k] = String(src[k]); changed = true; }
          });
          if (changed && typeof o.onMeta === 'function') {
            try {
              o.onMeta({ desc: o.desc || '', year: o.year || '', kind: o.kind || '', status: o.status || '' });
            } catch (e) { }
          }
          return changed;
        }
        var metaFallbackDone = false;
        function maybeBackfillMeta() {
          if (metaFallbackDone || !o.cardFacts || o.desc || !o.title || st.halted) return;
          metaFallbackDone = true;
          post('/api/anime/onsrc/search', { q: o.title }).then(function (r) {
            if (done || my !== LOAD_SEQ || st.halted) return;
            var items = (r && r.items) || [];
            var hit = items.filter(function (x) {
              return String(x.sid) === String(o.sid);
            })[0] || items[0];
            if (hit && applyMeta(hit)) paintHead();
          }).catch(function () { /* 拿不到就只少一段简介，不影响播放 */ });
        }
        detailP.then(function (r) {
          if (my === LOAD_SEQ) st.loading = false;
          if (my !== LOAD_SEQ || !r) return;
          if (r.ok === false) { st.loadFailed = true; sayBad(r.error || '取线路失败'); return; }
          var metaUpdated = applyMeta(r);
          st.lines = r.lines || [];
          if (!st.lines.length) { sayBad('这部一条线路都没有'); return; }
          st.ep = (st.lines[0].eps || [{}])[0].no || 1;
          /* 集数并集：一条线路只有十几集的情况很常见（用户："部分流是凑数的"）。
             这里把每条线路的集数合起来，某一集只要有一条线路有，就能点。 */
          var seen = {}, all = [];
          st.have = {};
          st.lines.forEach(function (L2) {
            if (L2.vip) return;                 /* 加密源给的集数不参与并集：点了也放不了 */
            (L2.eps || []).forEach(function (e) {
              if (!seen[e.no]) { seen[e.no] = e; all.push(e); }
              (st.have[e.no] = st.have[e.no] || []).push(L2.line);
            });
          });
          all.sort(function (a, b) { return a.no - b.no; });
 /*：电影只留一条「正片」—— 源站把同一部片子拆成 2~5 个「集」，
             全都指向同一部电影（用户截图：你的名字 2 集、辉夜剧场版 5 集）。 */
          st.movie = isMovie(o);
          if (st.movie && all.length > 1) all = [all[0]];
          st.allEps = all;
          st.eps = all;
          onsrcEmptyHide(ui);
          osEpN(ui, st.movie ? '1 部' : (st.eps.length + ' 集'));
          if (metaUpdated) paintHead();
          else if (ui.factsEl) ui.factsEl.innerHTML = osFacts(o, st.lines.length, st.eps.length);
          /* 仅在 prepare 与 detail 均无简介时才补一次兜底搜索，避免重复刷新导致列表跳动。 */
          if (!o.desc) maybeBackfillMeta();
 /*：别等「测通」才给默认线路。第一次打开 OSPROBE 是空的，
             st.cur 会一直停在 0，onsrcPaintLines 里找不到 L 就把集数整片清空 ——
             界面看到的「测半天没反应，也点不出什么东西」就是这个。 */
          var firstLine = st.lines.filter(function (L) { return !L.vip; })[0] || st.lines[0];
          st.cur = firstLine ? firstLine.line : 0;
          var ok = st.lines.filter(function (L) {
            var p = st.probe[L.line];
            return p && p.state === 'ok';
          })[0];
          if (ok) { st.picked = true; st.cur = ok.line; }
          /* 预热：优先预热用户最可能点开的那一集（续播集 / 下一集，否则第 1 集）。 */
          var owWarm = (typeof window.MH_ANIME_ONLINE_WATCH === 'function')
            ? window.MH_ANIME_ONLINE_WATCH(st.title) : null;
          var targetEp = Number(o.resumeEp) || 0;
          if (!(targetEp > 0) && owWarm && Number(owWarm.ep) > 0) {
            targetEp = owWarm.done ? (Number(owWarm.ep) + 1) : Number(owWarm.ep);
          }
          var warmIdx = -1;
          if (targetEp > 0) {
            for (var wi = 0; wi < st.eps.length; wi++) {
              if (Number(st.eps[wi].no) === targetEp) { warmIdx = wi; break; }
            }
          }
          var warmEp = warmIdx >= 0 ? st.eps[warmIdx].no : st.ep;
          if (st.cur && !o.autoPlay) {
            post('/api/anime/onsrc/warm', {
              sid: sid, line: st.cur, ep: warmEp, source: st.src || ''
            }).catch(function () { });
          }
          /* 集数一画出来就能点（st.cur 已经有默认线路）。体检只决定"默认选哪条"，
             不该挡用户，所以不再宣布"正在测"，延后静默跑。 */
          ui.msgEl.className = 'osmsgtxt ok';
          ui.msgEl.textContent = '点一集就播';
          onsrcPaintLines(ui, st, warmIdx >= 4);
          if (o.autoPlay) {
            o.autoPlay = false;
            var autoEp = warmEp;
            var autoStart = Number(o.resumeStart) || 0;
            o.resumeEp = 0;
            o.resumeStart = 0;
            var autoRow = (st.epCtrl && warmIdx >= 0 ? st.epCtrl.ensureIdx(warmIdx) : null)
              || ui.epEl.querySelector('.eprow[data-ep="' + autoEp + '"]');
            osSyncQueue(autoEp);
            onsrcPlayEp(ui, o, st, autoEp, autoRow,
              Number(autoRow && autoRow.getAttribute('data-oline')) || 0, null, autoStart);
          }
          setTimeout(function () { onsrcProbeNext(ui, o, st); }, 900);
          /* 2.9：「只有点击才开始寻找和加载」——
             面板打开只测线路，BT / 在线源一个请求都不发。 */
 /*：自动下滑到番剧信息卡（若已自动定位到上次观看集数则不抢滚）。 */
          if (warmIdx < 4) {
            setTimeout(function () {
              if (!st.halted && !st.scrollMoved) onsrcScrollToHead(ui);
            }, 100);
          }
        }).catch(function (e) {
          if (my !== LOAD_SEQ) return;
          st.loading = false;
          st.loadFailed = true;
          sayBad('取线路失败：' + ((e && e.message) || e));
        });
      }
 /* ★ 线路全死时的**面板级**跨源恢复。最多一次、不自动播放：
         用当前作品身份发 prepare(exclude=当前源)，换到新源后原地重载集数；
         所有源都不行就明确说「没有别的在线源」，并让前端停手。 */
      st.onAllDead = function () {
        if (!o.title || st.halted || st.recoverTried || st.recovering || st.last) return;
        var oldSrc = st.src || o.src || '';
        if (!oldSrc) return;
        st.recoverTried = true;
        st.recovering = true;
        var my = ++RECOVER_SEQ;
        ui.msgEl.className = 'osmsgtxt busy';
        ui.msgEl.textContent = '这个源连不上，正在找下一家…';
        ui.msgEl.hidden = false;
        post('/api/anime/onsrc/prepare', {
          q: o.title, year: o.year || '', subject: o.subject || '', jp: o.jp || '',
          source: '', sid: '', cover: o.cover || '', exclude: oldSrc
        }).then(function (r) {
          if (my !== RECOVER_SEQ) return;
          st.recovering = false;
          if (st.halted) return;
          if (!r || r.ok === false || !r.source || String(r.source) === String(oldSrc)) {
            ui.msgEl.className = 'osmsgtxt bad';
            ui.msgEl.textContent = '这个源连不上，也没有别的在线源了 —— 可以退回上一页用「资源下载」';
            ui.msgEl.hidden = false;
            return;
          }
          var ask = document.getElementById('osSwitchAsk');
          if (ask && ask.parentNode) ask.parentNode.removeChild(ask);
          o.source = r.source;
          o.src = r.source;
          o.srcLabel = srcLabelOf(r.source);
          if (r.sid) o.sid = r.sid;
          /* 这一份结果里可能只有身份（quick）：load() 会自己按需取详情。 */
          o.detail = r;
          ui.msgEl.className = 'osmsgtxt ok';
          ui.msgEl.textContent = '已换到 ' + o.srcLabel + '，点一集就播';
          ui.msgEl.hidden = false;
          load(r.sid, r.title || o.title);
        }, function (e) {
          if (my !== RECOVER_SEQ) return;
          st.recovering = false;
          if (st.halted) return;
          ui.msgEl.className = 'osmsgtxt bad';
          ui.msgEl.textContent = '这个源连不上，找下一家时出错：' + ((e && e.message) || e);
          ui.msgEl.hidden = false;
        });
      };
      ui.wrap.addEventListener('click', function (ev) {
        if (ev.target.closest && ev.target.closest('[data-osretry]')) load(o.sid);
      });
      /* 在线看不再有「选中 / 批量删除」这一套：单击一集直接播（和卡里统一）。
         播放队列按整季 st.eps 交给播放器（跨分页连播不中断）。 */
      function osSyncQueue(activeEp) {
        if (!window.MHPLAYER || !window.MHPLAYER.setQueue) return;
        var list = (st.eps || []).filter(function (e) { return Number(e.no) > 0; });
        if (list.length < 2) { window.MHPLAYER.setQueue([], 0, null); return; }
        var ow = (typeof window.MH_ANIME_ONLINE_WATCH === 'function')
          ? window.MH_ANIME_ONLINE_WATCH(st.title) : null;
        var owEps = (ow && ow.eps) || {};
        var items = list.map(function (e) {
          return {
            label: '第 ' + e.no + ' 集',
            path: '',
            seen: !!owEps[String(e.no)] || e.no === st.last
          };
        });
        var epNo = typeof activeEp === 'number'
          ? activeEp
          : Number(activeEp && activeEp.getAttribute && activeEp.getAttribute('data-ep')) || 0;
        var idx = 0;
        for (var k = 0; k < list.length; k++) {
          if (Number(list[k].no) === epNo) { idx = k; break; }
        }
        window.MHPLAYER.setQueue(items, idx, function (i) {
          var epObj = list[i];
          if (!epObj) return;
          var epIdx = st.eps.indexOf(epObj);
          var row = (st.epCtrl && epIdx >= 0 ? st.epCtrl.ensureIdx(epIdx) : null)
            || ui.epEl.querySelector('.eprow[data-ep="' + epObj.no + '"]');
          onsrcPlayEp(ui, o, st, epObj.no, row,
            Number(row && row.getAttribute('data-oline')) || 0, null, 0);
        });
      }
      function osPlay(row) {
        var epNo = Number(row && row.getAttribute && row.getAttribute('data-ep')) || 0;
        /* 线路还没就位（用户点了 Bangumi 占位行）：不跳空白播放页，
           只提示「正在匹配线路」，且绝不打断正在跑的那次加载（不重入 detail）。 */
        if (!st.lines || !st.lines.length) {
          toast('正在匹配在线线路，请稍候…');
          if (!st.loading) { try { load(o.sid); } catch (e) { } }
          return;
        }
        onsrcPlayEp(ui, o, st, epNo, row,
          Number(row.getAttribute('data-oline')) || 0, null);
      }
      ui.epEl.addEventListener('click', function (ev) {
        var row = ev.target.closest && ev.target.closest('.eprow');
        if (!row) return;
        if (!st.lines || !st.lines.length) { osPlay(row); return; }
        osSyncQueue(row);
        osPlay(row);
      });
      ui.wrap.addEventListener('wheel', function () { st.scrollMoved = true; }, { passive: true });
      ui.wrap.addEventListener('touchmove', function () { st.scrollMoved = true; }, { passive: true });
      /* 简介被 3 行截断时：鼠标移上去铺一层淡遮罩提示可点，点一下原地展开 / 收起。
         不再摆「展开」按钮（「光标放上去给文字略淡的阴影遮罩，
         然后点击后就能展开了」）。 */
      function syncDescBox() {
        if (!ui.descBox || !ui.descEl) return;
        ui.descEl.classList.remove('open');
        ui.descBox.classList.remove('canopen', 'open');
        if (ui.descEl.hidden) return;
        /* -webkit-line-clamp 会把 scrollHeight 也压成可视高度：临时放开量全文 */
        ui.descEl.classList.add('measuring');
        var full = ui.descEl.scrollHeight;
        ui.descEl.classList.remove('measuring');
        if (full > ui.descEl.clientHeight + 2) ui.descBox.classList.add('canopen');
      }
      if (ui.descBox) ui.descBox.onclick = function () {
        if (!ui.descBox.classList.contains('canopen')) return;
        var open = ui.descEl.classList.toggle('open');
        ui.descBox.classList.toggle('open', open);
      };
      setTimeout(syncDescBox, 0);
      /* 简介可能是异步回来的（换季 / 详情晚到），也可能因为窗口宽度变化行数变了：
         用 ResizeObserver 重新量一次，别只靠上面那一枪（用户已经两次遇到"没遮罩"）。 */
      /* 简介文字是异步换的（换季 / 详情晚到）时宽度不变，ResizeObserver 不会响：
         再挂一个 MutationObserver，只认文字变化。 */
      if (window.MutationObserver && ui.descEl) {
        try {
          descMO = new MutationObserver(function () { setTimeout(syncDescBox, 0); });
          descMO.observe(ui.descEl, { childList: true, characterData: true, subtree: true });
        } catch (e) { /* 老内核没有就算了，上面还有定时那一枪 */ }
      }
      if (window.ResizeObserver && ui.descEl) {
        try {
          var descW = 0;
          descRO = new ResizeObserver(function () {
            /* 只认**宽度**变化：syncDescBox 自己会临时改高度（measuring），
               不挡住的话观察者会被自己的测量触发成死循环。 */
            var w = ui.descEl.clientWidth;
            if (!w || w === descW) return;
            descW = w;
            if (!ui.descEl.classList.contains('open')) syncDescBox();
          });
          descRO.observe(ui.descEl);
        } catch (e) { /* 量不了就退回上面的定时那一枪 */ }
      }
      var closeBtn = ui.wrap.querySelector('[data-a="close"]');
      if (closeBtn) closeBtn.onclick = quit;
      if (ui.backBtn) ui.backBtn.onclick = quit;
      ui.wrap.onclick = function (ev) { if (ev.target === ui.wrap) quit(); };
      /* 搜索页左栏：评分角标 + 放送状态徽章 + 标签（超过 10 个折叠）+ 缺封面时用 Bangumi 封面补。 */
      function paintCovScore(sc) {
        var v = Number(sc || 0);
        if (!ui.covEl || !(v > 0) || o.compact) return;
        var foot = ui.covEl.querySelector('.anicovfoot');
        if (!foot) {
          foot = document.createElement('span');
          foot.className = 'anicovfoot';
          ui.covEl.appendChild(foot);
        }
        foot.innerHTML = '<em class="aniscore">BGM ' + v.toFixed(1) + '</em>';
      }
      if (Number(o.score || 0) > 0) paintCovScore(o.score);
      (function paintPanelAir() {
        var airEl = ui.airEl;
        if (!airEl || o.compact) return;
        var localSer = libHit && libHit.series;
        function renderAir(eps, aired, fin) {
          var main = '', tone = 'mute';
          if (fin && eps > 0) {
            main = '已完结 · 全 ' + eps + ' 集';
          } else if (!fin && aired > 0) {
            main = '连载中 · 更至第 ' + aired + ' 集 / 共 ' + (eps > 0 ? eps : '?') + ' 集';
            tone = 'accent';
          } else if (!fin && aired === 0 && eps > 0) {
            main = '未开播';
          } else {
            airEl.hidden = true;
            airEl.innerHTML = '';
            return;
          }
          var localN = (localSer && localSer.eps) ? localSer.eps.length : 0;
          airEl.hidden = false;
          airEl.className = 'andair ' + tone;
          airEl.innerHTML = '<span class="andair-main">' + esc(main) + '</span>'
            + (localLib && localN > 0
              ? '<span class="andair-sub">本地 ' + localN + ' 集</span>' : '');
        }
        if (localSer && typeof localSer.bgmFinished === 'boolean') {
          renderAir(Number(localSer.bgmEps) || 0, Number(localSer.bgmAired) || 0, localSer.bgmFinished);
          return;
        }
        api('/api/anime/aired?q=' + encodeURIComponent(o.title)
            + '&dir=' + encodeURIComponent((localSer && localSer.dir) || '')).then(function (r) {
          if (done || !r || !r.ok) return;
          var eps = Math.max(0, Number(r.total || r.eps) || 0);
          var aired = Math.max(0, Number(r.aired) || 0);
          var fin = typeof r.finished === 'boolean' ? r.finished : (eps > 0 && aired >= eps);
          renderAir(eps, aired, fin);
        }).catch(function () { /* 静默：取不到放送状态不阻塞在线看 */ });
      })();
      (function setupPanelTags() {
        var box = ui.tagsEl;
        if (!box) return;
        var tags = null, open = false, MAX = 10;
        var draw = function () {
          if (!tags || !tags.length) { box.hidden = true; return; }
          box.hidden = false;
          var show = open ? tags : tags.slice(0, MAX);
          var html = show.map(function (t) {
            return '<button class="ostag" type="button" data-ostag="' + esc(t) + '">'
              + esc(t) + '</button>';
          }).join('');
          if (tags.length > MAX) {
            html += '<button class="ostag ostagmore" type="button" data-ostagmore="1">'
              + (open ? '收起' : '更多 ' + (tags.length - MAX)) + '</button>';
          }
          box.innerHTML = '<b class="cardostags-h">标签</b><div class="cardostags-list">' + html + '</div>';
        };
        var take = function (v) {
          tags = (v || []).map(function (t) {
            return typeof t === 'string' ? t : (t && t.name) || '';
          }).filter(function (t) { return !!t; });
        };
        box.onclick = function (ev) {
          var more = ev.target.closest && ev.target.closest('[data-ostagmore]');
          if (more) { open = !open; draw(); return; }
          var b = ev.target.closest && ev.target.closest('[data-ostag]');
          if (b && window.MH_TAG_OPEN) window.MH_TAG_OPEN(b.getAttribute('data-ostag'), b);
        };
        /* 唯一的标签上屏出口：不再自己发 /api/anime/subject（统一走 fetchMeta），
           只把数据交给 draw；subject helper 回来时通过 tagsApi.set 补画。 */
        tagsApi = { set: function (v) { take(v); draw(); } };
        if (o.tags) { take(o.tags); draw(); }
      })();
      load(o.sid, '');
      return quit;
    }

  return {
    onsrcRun: onsrcRun
  };
};
