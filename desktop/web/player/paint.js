/** 播放器子模块：paint.js（从 player-dock.js 拆分）。 */
window.MHPD_PAINT = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$, VOL_SCALE = C.VOL_SCALE;

  /* --------------------------------------------------------------- 绘制 */

  function tickNow() { return S.st; }

  /** 文字不要硬切：先压暗 90ms，再换字。自动换源时标题/状态位不会"啪"地跳。 */
  function smoothText(el, text) {
    if (!el || el.textContent === text) return;
    if (el._swapT) clearTimeout(el._swapT);
    el.classList.add('swap');
    el._swapT = setTimeout(function () {
      el.textContent = text;
      el.classList.remove('swap');
      el._swapT = 0;
    }, 90);
  }

  /* 缓冲三点：延迟 250ms 才出现、出现后至少停 500ms。
     短缓冲一闪而过等于没有提示，来回闪比不显示更烦。 */
  function paintTip(want, err) {
    var tip = $('pdTip');
    if (!tip) return;
    var now = Date.now();
    if (err) {
      clearTimeout(S.tipT);
      S.tipT = 0;
      S.tipWant = false;
      S.tipWantAt = 0;
      S.tipAt = 0;
      tip.classList.remove('on');
      return;
    }
    S.tipWant = !!want;
    if (S.tipT) { clearTimeout(S.tipT); S.tipT = 0; }
    if (S.tipWant) {
      if (tip.classList.contains('on')) return;
      if (!S.tipWantAt) S.tipWantAt = now;
      var wait = 250 - (now - S.tipWantAt);
      if (wait <= 0) { tip.classList.add('on'); S.tipAt = now; return; }
      S.tipT = setTimeout(function () {
        S.tipT = 0;
        if (!S.tipWant) return;
        tip.classList.add('on');
        S.tipAt = Date.now();
      }, wait);
      return;
    }
    S.tipWantAt = 0;
    if (!tip.classList.contains('on')) return;
    var held = now - S.tipAt;
    if (held >= 500) { tip.classList.remove('on'); return; }
    S.tipT = setTimeout(function () {
      S.tipT = 0;
      if (!S.tipWant) tip.classList.remove('on');
    }, 500 - held);
  }

  var lastProgKey = '';
  var lastProgPos = -1;
  var lastProgAt = 0;

  /** 上报当前播放进度（本地/在线统一走 /api/anime/progress），并广播 mh:anime-progress 实时刷新左栏与详情页。 */
  function reportProgress(force, doneOverride) {
    var s = S.st;
    if (!s) return;
    var pos = Number(s.pos) || 0;
    var dur = Number(s.duration) || 0;
    var ended = !!s.ended || !!doneOverride;
    var done = ended || (dur > 60 && ((pos / dur) >= 0.90 || (dur - pos) <= 90));
    var payload = null;
    var key = '';
    if (S.onsrc && S.onsrc.title && S.onsrc.ep) {
      key = 'on:' + S.onsrc.title + '#' + S.onsrc.ep;
      payload = {
        name: String(S.onsrc.title),
        ep: Number(S.onsrc.ep) || 0,
        label: '第 ' + S.onsrc.ep + ' 集',
        pos: pos,
        duration: dur,
        done: done,
        count: Number(S.onsrc.count) || 0,
        cover: String(S.onsrc.cover || ''),
        sid: String(S.onsrc.sid || ''),
        source: String(S.onsrc.source || ''),
        year: String(S.onsrc.year || ''),
        subject: String(S.onsrc.subject || ''),
        kind: String(S.onsrc.kind || ''),
        status: String(S.onsrc.status || ''),
        desc: String(S.onsrc.desc || ''),
        dir: String(S.onsrc.dir || '')
      };
    } else {
      var p = String(s.media || s.path || '').trim();
      if (!p || s.kind === 'url') return;
      key = 'loc:' + p;
      payload = { path: p, pos: pos, duration: dur, done: done };
    }
    var now = Date.now();
    if (!force) {
      if (dur <= 0 && pos <= 0) return;
      if (key === lastProgKey && Math.abs(pos - lastProgPos) < 5 && (now - lastProgAt) < 10000) return;
    }
    lastProgKey = key;
    lastProgPos = pos;
    lastProgAt = now;
    if (typeof post === 'function') {
      post('/api/anime/progress', payload).then(function (res) {
        var detail = Object.assign({}, payload, res || {});
        try { window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: detail })); } catch (e) { }
        if (window.MHRESUME && typeof MHRESUME.reload === 'function') MHRESUME.reload();
      }).catch(function () { });
    }
  }

  /* 错误条：安全构建 DOM（禁用 innerHTML），用 errSig 避免 300ms tick 吃掉点击。 */
  function clearErrState(dismissVal) {
    if (S.errTimer) { clearTimeout(S.errTimer); S.errTimer = 0; }
    S.errMsg = '';
    S.errDismissed = dismissVal || '';
    S.errSig = '';
    var e = $('pdErr');
    if (e) e.hidden = true;
  }

  function hasNextSource() {
    return !!(S.onsrc && Array.isArray(S.onsrc.sources) && S.onsrc.sources.length > 1
      && typeof S.onsrc.pick === 'function');
  }

  function canRetryCurrent(s) {
    if (S.queue && typeof S.queue.play === 'function' && S.queue.items && S.queue.items.length) return true;
    if (S.onsrc && S.onsrc.title && S.onsrc.source) return true;
    return !!(s && (s.media || s.path));
  }

  function showRetryErr(err) {
    var msg = '重试失败：' + ((err && err.message) || err);
    if (window.MHPLAYER && typeof window.MHPLAYER.showErr === 'function') {
      window.MHPLAYER.showErr(msg);
      return;
    }
    S.errMsg = msg;
    paintErrBar(S.st || {});
  }

  function retryCurrent(s) {
    if (S.srcPending) return;
    clearErrState('');
    S.lastErr = '';
    S.playingAt = 0;
    if (S.queue && typeof S.queue.play === 'function' && S.queue.items && S.queue.items.length) {
      say('正在重试当前源…', 2400);
      try { S.queue.play(S.queue.index); } catch (e) { }
      return;
    }
    var curPos = Math.max(0, Number(s && s.pos) || 0);
    if (S.onsrc && S.onsrc.title && S.onsrc.source) {
      say('正在重试当前源…', 2400);
      var o = S.onsrc;
      C.postJSON('/api/anime/onsrc/pick', {
        title: o.title || '', ep: o.ep || 1, year: o.year || '',
        source: o.source, subject: o.subject || '', pos: curPos > 0 ? curPos : 0
      }).then(function (r) {
        if (!r || r.ok === false || !r.token) throw new Error((r && r.error) || '重试失败');
        return C.postJSON('/api/anime/onsrc/open', {
          token: r.token, title: (s && s.title) || o.title || '', start: Number(r.pos) || curPos || 0
        });
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '重试失败');
        tick();
      }).catch(function (err) {
        showRetryErr(err);
      });
      return;
    }
    if (s && (s.media || s.path)) {
      say('正在重新打开…', 2400);
      C.postJSON('/api/anime/open', {
        path: s.media || s.path, title: s.title || '', start: curPos
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '重试失败');
        tick();
      }).catch(function (err) {
        showRetryErr(err);
      });
    }
  }

  function switchNextSource() {
    if (S.srcPending || !hasNextSource()) return;
    var list = S.onsrc.sources;
    var curId = String(S.onsrc.source || '');
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === curId) { idx = i; break; }
    }
    var next = list[(idx + 1) % list.length];
    if (!next || !next.id) return;
    clearErrState('');
    S.lastErr = '';
    S.playingAt = 0;
    try { S.onsrc.pick(next.id); } catch (e) { }
  }

  function paintErrBar(s) {
    var rawErr = S.errMsg || ((s.alive === false && s.error) ? String(s.error) : '');
    if (!rawErr) S.errDismissed = '';
    var err = (rawErr && rawErr !== S.errDismissed) ? rawErr : '';
    var e = $('pdErr');
    if (!e) return err;
    if (!err) {
      e.hidden = true;
      S.errSig = '';
      return '';
    }
    var nextOk = hasNextSource();
    var retryOk = canRetryCurrent(s);
    var busy = !!S.srcPending;
    var sig = [err, retryOk ? '1' : '0', nextOk ? '1' : '0', busy ? '1' : '0'].join('|');
    e.hidden = false;
    if (sig === S.errSig && e.firstChild) return err;
    S.errSig = sig;
    while (e.firstChild) e.removeChild(e.firstChild);

    var msg = document.createElement('span');
    msg.className = 'pderr-msg';
    msg.textContent = err;
    e.appendChild(msg);

    var acts = document.createElement('span');
    acts.className = 'pderr-acts';
    if (retryOk) {
      var bRetry = document.createElement('button');
      bRetry.type = 'button';
      bRetry.className = 'pderr-btn pderr-retry';
      bRetry.textContent = '重试当前源';
      bRetry.disabled = busy;
      bRetry.onclick = function () { retryCurrent(S.st || s); };
      acts.appendChild(bRetry);
    }
    if (nextOk) {
      var bNext = document.createElement('button');
      bNext.type = 'button';
      bNext.className = 'pderr-btn pderr-next';
      bNext.textContent = '换下一个源';
      bNext.disabled = busy;
      bNext.onclick = function () { switchNextSource(); };
      acts.appendChild(bNext);
    }
    var bClose = document.createElement('button');
    bClose.type = 'button';
    bClose.className = 'pderr-btn pderr-close';
    bClose.textContent = '收起';
    bClose.onclick = function () { clearErrState(rawErr); };
    acts.appendChild(bClose);

    e.appendChild(acts);
    return err;
  }

  function paint(s) {
    if (!s || typeof s !== 'object') return;
    S.st = s;

    /* 片源比例变了（换集 / 右键改画面比例）：视频矩形立刻重算。
       宿主拿矩形当 mpv 画布，晚一拍就是过渡里的一帧黑边。 */
    var aspNow = C.sourceAspect();
    if (aspNow !== S.vAspect) {
      S.vAspect = aspNow;
      if (S.open) C.layoutOnce();
    }

    if ($('pdTitle')) {
      var title = String(s.title || '播放器');
      smoothText($('pdTitle'), title);
    }
    if ($('pdSub') && !(S.sayUntil && Date.now() < S.sayUntil)) {
      var isOnline = s.kind === 'url' || !!S.onsrc;
      var bits = [isOnline ? '在线' : '本地'];
      if (s.phase === 'opening' || (isOnline && s.alive === false && !s.error)) bits.push('准备中');
      else if (s.alive === false) bits.push('已停止');
      if (s.error) bits.push('出错');
      smoothText($('pdSub'), bits.join(' · '));
    }
    C.SRC.paintSrcChip();

    var ended = !!s.ended;
    /* 片尾自动下一集：只在 ended 由 false 变 true 那一拍触发一次；
       同时立即落盘 done=true 推进「继续观看」到下一集。 */
    if (ended && !S.lastEnded) {
      reportProgress(true, true);
      /* 「留在本集」后本集不再自动连播（换集时 goQueue 清零）。 */
      if (!S.stayOnEp && C.queueHas() && S.queue.index < S.queue.items.length - 1) {
        setTimeout(function () { C.stepQueue(1); }, 0);
      }
    } else if (s.phase === 'playing') {
      reportProgress(false, false);
    }
    S.lastEnded = ended;
    /* 起播阶段只认后端 phase：opening/loading 时 mpv 的 pause 也是 true，
       但这一拍是"正在起播"，不该把按钮画成暂停。 */
    var paused = s.phase === 'paused' || s.phase === 'error' || ended;
    /* 暂停时方向键只步进、不进长按（见 web/player/input.js）。 */
    if (C.INPUT) C.fireInput(C.INPUT.setPaused(paused));
    if ($('pdPlay')) {
      C.icon($('pdPlay'), paused ? ICON.play : ICON.pause);
      $('pdPlay').setAttribute('aria-label', paused ? '播放' : '暂停');
    }
    if ($('pdMiniPlay')) {
      C.icon($('pdMiniPlay'), paused ? ICON.play : ICON.pause);
      $('pdMiniPlay').setAttribute('aria-label', paused ? '播放' : '暂停');
    }

    var dur = Number(s.duration) || 0;
    var rawPos = Number(s.pos) || 0;
    var pos = rawPos;
    if (S.optUntil && Date.now() < S.optUntil && S.optPos >= 0) {
      if (Math.abs(rawPos - S.optPos) <= 1.2) {
        S.optUntil = 0;
        S.optPos = -1;
      } else {
        pos = S.optPos;
      }
    }
    if (C.INPUT && C.INPUT.setDuration) C.INPUT.setDuration(dur);
    /* 剩余 3 分钟发一次钩子：调用方据此提前准备下一集（不切画面）。 */
    var remain = dur - rawPos;
    if (dur > 0 && remain > 0 && remain <= 180) {
      if (!S.nearEndFired) {
        S.nearEndFired = true;
        try { window.dispatchEvent(new CustomEvent('mhplayer:near-end')); } catch (e) { }
      }
    } else if (remain > 240) {
      S.nearEndFired = false;
    }
    if ($('pdTime') && !S.dragSeek) $('pdTime').textContent = C.fmt(pos) + ' / ' + C.fmt(dur);
    var seek = $('pdSeek');
    if (seek && !S.dragSeek) {
      seek.disabled = dur <= 0;
      if (dur > 0) { seek.max = String(dur); seek.value = String(Math.min(pos, dur)); }
      else { seek.max = '1000'; seek.value = '0'; }
      C.fill(seek);
    }
    C.paintChaptersAndSkip(s, pos, dur);
    C.paintNextCard(s, pos, dur);
    C.maybeRestoreSeriesPrefs(s);
    var vol = Number(s.volume);
    if ($('pdVol') && !isNaN(vol) && document.activeElement !== $('pdVol')) {
      $('pdVol').value = String(Math.max(0, Math.min(100, vol / VOL_SCALE)));
      C.fill($('pdVol'));
    }
    if ($('pdFull')) {
      C.icon($('pdFull'), S.full ? ICON.exit : ICON.full);
      $('pdFull').setAttribute('aria-label', S.full ? '退出全屏' : '全屏');
    }
    if ($('pdPrev') || $('pdNext')) {
      var has = C.queueHas();
      if ($('pdPrev')) $('pdPrev').disabled = !has || S.queue.index <= 0;
      if ($('pdNext')) $('pdNext').disabled = !has || S.queue.index >= S.queue.items.length - 1;
    }
    C.paintQueueBtn();
    if ($('pdMute')) {
      C.icon($('pdMute'), s.mute ? ICON.mute : ICON.vol);
      $('pdMute').setAttribute('aria-label', s.mute ? '取消静音' : '静音');
    }

    var subN = C.tracks('sub').length;
    var audN = C.tracks('audio').length;
    var sid = s.sid;
    var subOn = sid !== null && sid !== undefined && String(sid) !== 'no' && String(sid) !== '';
    var aid = s.aid;
    var audioOn = aid !== null && aid !== undefined && String(aid) !== 'no' && String(aid) !== '';

    // 网页版按 Esc 退出浏览器全屏时，浏览器原生消费 Esc 并触发 fullscreenchange，
    // 同步收口 .pd-full 直接回到停靠详情页（fromKey=true，不主动叫出上下栏）。
    if (typeof document !== 'undefined' && !window.__mhPdFsBound) {
      window.__mhPdFsBound = true;
      document.addEventListener('fullscreenchange', function () {
        if (!document.fullscreenElement && S.open && S.full && !S.fullSwitch) {
          C.setFull(false, true);
        }
      });
    }

    var subs = $('pdSubs');
    if (subs) {
      subs.hidden = false;
      subs.classList.toggle('on', subOn);
      subs.setAttribute('aria-label', subOn ? '字幕轨（开）' : '字幕轨');
    }
    var audio = $('pdAudio');
    if (audio) {
      audio.hidden = audN <= 1;
      audio.classList.toggle('on', audioOn);
      audio.setAttribute('aria-label', audN > 1 ? ('音轨 · ' + audN + ' 条') : '音轨');
    }

    var mode = String(s.frameMode || (s.frameGen ? 'rife' : 'off'));
    var sr = !!s.superRes;
    /* 2026-11-25：不再有"片源够清晰就跳过超分"。开着就挂；只有挂载失败
       （srActive === false）时才不在按钮上写档位。 */
    var srOn = (s.height > 0 && s.srActive === false) ? false : sr;
    if ($('pdEnh')) {
      if (window.MHWEB) {
        $('pdEnh').classList.remove('on', 'risky');
        var webEnhEl = $('pdEnhLabel');
        if (webEnhEl) webEnhEl.textContent = '外观';
        $('pdEnh').setAttribute('aria-label', '栏外观');
        $('pdEnh').title = '栏不透明度与底色';
      } else {
        $('pdEnh').classList.toggle('on', mode !== 'off' || srOn);
        /* 顶栏 chip 与抽屉同口径：只有明确 4K 源才标红。 */
        var ulOn = srOn && String(s.tier || '').toLowerCase() === 'ul';
        var chipVendor = Number((S.plugins && S.plugins.gpuVendor) || 0);
        var chipVh = Number(s.videoHeight) || 0;
        var chipUlRisky = ulOn && (!window.MHUL || MHUL.risky(chipVendor, chipVh));
        $('pdEnh').classList.toggle('risky', chipUlRisky);
        /* modeLabel 自带「GPU」，别拼成「插帧 GPU」。
           ⚠ 写 #pdEnhLabel（不是 .textContent）—— 否则闪电图标每次 tick 都被吃掉。 */
        var enhLabel = (mode !== 'off' || srOn)
          ? '增强 · ' + (mode !== 'off' ? C.modeLabel(mode) : '')
            + (mode !== 'off' && srOn ? ' + ' : '') + (srOn ? String(s.tier || 'm').toUpperCase() : '')
          : '增强';
        var enhEl = $('pdEnhLabel');
        if (enhEl) enhEl.textContent = enhLabel;
        $('pdEnh').setAttribute('aria-label',
          '画质增强：' + (mode === 'off' ? '不插帧' : C.modeLabel(mode)) + ' · Anime4K '
          + (srOn ? String(s.tier || 'm').toUpperCase() : (sr ? '未挂上' : '关'))
          + (ulOn ? '（UL 档不推荐使用）' : ''));
        $('pdEnh').title = (sr && !srOn)
          ? 'Anime4K 着色器没挂上（检查插件目录 / mpv 日志）'
          : ulOn
            ? 'UL 档不推荐使用：最吃 GPU，4K 片源容易掉帧。要清晰选 L，要稳选 M。'
            : '增强侧边栏：插帧 / Anime4K 超分，栏不透明度与底色也在里面';
      }
    }
    if ($('pdFull')) {
      C.icon($('pdFull'), S.full ? ICON.exit : ICON.full);
      $('pdFull').setAttribute('aria-label', S.full ? '退出全屏' : '全屏');
    }

    var qb = $('pdQueue');
    if (qb && !qb.hidden && !qb.title) qb.title = '选集（点击展开，可切换上/下集）';

    var err = paintErrBar(s);
    /* 载入中：视频窗藏起来，让页面里的三点呼吸露出来（原生窗永远盖在网页上面）。
       「视频加载的时候要有软件统一的加载那三个点浮动的动画」。 */
    /* 加载态只由后端 phase 决定：没有最短展示时长，也不拿时长去猜。
       opening = 已发 loadfile、还没加载完；loading = 已加载、等首帧（preroll）。
       ⚠ 不要拿 `frameReady`（video-pts）判"有没有画面"：本进程用 render API
       自己画纹理，它常年是 no（2026-11-25 实测播到 56 秒仍是 false）。
       透桌面由宿主那层整窗黑背衬兜，跟这个标志无关。 */
    var titleNow = String(s.title || '');
    if (titleNow && titleNow !== S.lastTitle) {
      S.lastTitle = titleNow;
      S.playingAt = 0;
    }
    var loading = s.ok !== false
      && (!s.phase || s.phase === 'idle' || s.phase === 'opening' || s.phase === 'loading');
    /* 播到一半等缓存：后端 paused-for-cache（phase 仍是 playing）。
       和起播 loading 分开 —— 视频窗保持可见，只在画面里露三点。 */
    var buffering = !loading && !err && s.phase === 'playing' && s.buffering === true;
    /* 起播期间**绝不自动转源**（实测：girigiri 还没出画面
       就被判成失败转去 age）。这里只记录首帧时间；是否允许转源由后端闸门
       决定（playing_at + 稳定期）。不再用"加载超过 N 秒"猜源坏了。 */
    var hasPicture = s.kind === 'url' && s.phase === 'playing';
    if (hasPicture && !S.playingAt) {
      S.playingAt = Date.now();
      C.postJSON('/api/anime/onsrc/playing', {}).catch(function () { });
    }
    /* 换源全程（解析、重开、原地 seek）也算等待：三点照常出现。 */
    var switching = s.switching === true;
    paintTip((loading || buffering || switching) && !err, !!err);
    /* B1：视频窗在页面下面。加载中 stage 铺一层深色底，三点才看得清；
       视频出来后底色必须让开，否则会盖住下面的画面。 */
    if (S.root) S.root.classList.toggle('vid-off', !!loading && !err);
    /* fullSwitch 不再参与显隐：全屏切换期间画面保持可见（见 setFull 的注释），
       否则会在切换的几百毫秒里露出一块空底板。 */
    var wantVid = !loading;
    if (S.vidShown !== wantVid) {
      S.vidShown = wantVid;
      /* 顺序不能反（R-G8）：藏窗**先收洞**，显窗**先显再开洞**。
         反过来的那一帧是"洞开着、窗里还没有像素"，在 DWM 上就是一块桌面。 */
      if (!S.vidShown) C.syncHole(null);
      C.host('mh_player_video', S.vidShown).then(function () {
        // 窗真到位了才开洞；顺便补一次落位（第一帧常贴在旧位置）
        if (S.vidShown) C.layoutOnce();
      }).catch(function () { });
    }

    if (!S.dm && window.MHDanmaku && $('pdDm')) S.dm = window.MHDanmaku.create($('pdDm'));
    C.paintDmChip();
    if (S.dm) {
      var dmMediaNow = C.currentDmMediaKey(s);
      if (dmMediaNow && S.dmLastMedia && dmMediaNow !== S.dmLastMedia) {
        C.resetDanmakuForMedia(false);
      }
      if (dmMediaNow) S.dmLastMedia = dmMediaNow;
      if (S.dm.cfg.enabled && !S.dmLoading && !S.dmKey && (s.title || s.media)) {
        C.loadDanmaku(false);
      }

      var mediaReady = s.ok !== false && s.alive !== false && !err && !loading && !switching && dur > 0;
      var picPlaying = mediaReady && s.phase === 'playing' && !ended && s.buffering !== true && S.vidShown === true;
      var dmSpeed = Number(s.holdRate) || Number(s.speed) || 1;

      if (!mediaReady) {
        // 加载/起播/切集/换源期间绝不提前发射弹幕，清空舞台并重置真起播闸门
        C.resetDmPlaybackGate(true);
      } else if (!S.dmStarted) {
        if (picPlaying && !S.dragSeek) {
          // 确认画面播放时间轴已实际推进（排除起播首帧未出或续播定位跳转的瞬态）
          if (S.dmAnchorPos < 0) {
            S.dmAnchorPos = rawPos;
          } else if (rawPos < S.dmAnchorPos - 0.05 || rawPos - S.dmAnchorPos > 1.5) {
            S.dmAnchorPos = rawPos;
          } else if (rawPos - S.dmAnchorPos > 0.02) {
            S.dmStarted = true;
            if (S.dmProbeT) { clearTimeout(S.dmProbeT); S.dmProbeT = 0; }
          }
          if (!S.dmStarted && !S.dmProbeT) {
            S.dmProbeT = setTimeout(function () {
              S.dmProbeT = 0;
              if (S.open && !S.dmStarted) tick();
            }, 80);
          }
        } else if (S.dmProbeT) {
          clearTimeout(S.dmProbeT);
          S.dmProbeT = 0;
        }
        if (S.dmStarted) {
          S.dm.sync(pos, false, dmSpeed);
        } else {
          S.dm.hold(pos);
        }
      } else {
        var dmPaused = paused || buffering || s.buffering === true || S.dragSeek || s.phase !== 'playing';
        S.dm.sync(pos, dmPaused, dmSpeed);
      }
    }

    /* 抽屉开着时跟着新状态重画 —— 但 300ms 一拍全量重建会把正在点的按钮换掉，
       所以先算签名，只有轨/档位/开关真变了才重画。 */
    if (S.menu) {
      var sig = C.menuSig();
      if (sig !== S.menuSig) {
        S.menuSig = sig;
        if (S.menu === 'dm' && $('pdDmQuery') && document.activeElement === $('pdDmQuery')) {
          C.syncDmStatusNodes();
        } else {
          C.renderMenu();
        }
      }
    }
    /* 在线流断了才触发自动转源；本地文件 / 用户暂停 / 还没出画面都不在此列。 */
    if (err && s.kind === 'url' && S.playingAt
      && err !== S.lastErr && typeof S.onFail === 'function') {
      try { S.onFail(err); } catch (e2) { /* 回调异常不许打断状态绘制 */ }
    }
    S.lastErr = err;
  }

  function tick() {
    if (!S.open) return;
    /* 位置跟随交给 watchLoop（rAF 每帧对账）；这里只管状态。 */
    C.host('mh_player_state').then(paint).catch(function () { });
  }

  /** 播放器自己的提示：写在顶栏状态位。
   *
   *  为什么不另起一条浮层 —— 视频是原生子窗，永远盖在网页上面；任何压在视频区
   *  的提示条都看不见（上一版就是这样， 第 6 条）。
   *  顶栏 34px 和底栏 52px 是唯一"露在外面"的两块 HTML，提示就住顶栏。 */
  function say(text, ms) {
    var el = $('pdSub');
    if (!el) return;
    S.sayText = String(text || '');
    S.sayUntil = Date.now() + (ms || 3200);
    el.textContent = S.sayText;
    el.classList.add('say');
    clearTimeout(S.msgT);
    S.msgT = setTimeout(function () {
      S.sayText = '';
      S.sayUntil = 0;
      el.classList.remove('say');
    }, ms || 3200);
    /* 栏收着的时候顶栏那行字根本看不见（右键菜单里的「播放速度 / 画面比例 /
       截图」就是这条路）。同一句提示改走中央 OSD —— 
       「还有更多操作也一样」，反馈不许依赖上下栏。 */
    if (!S.bars) osd('', String(text || ''));
  }

  /* ------------------------------------------------------------ 中央 OSD
   *
   *  「任何单击、双击、右键、键盘操作，通通不允许调用出上下栏……
   *  那就要对应的比如 2x 加速与空格代表暂停的图标显示在视频中间
   *  （应当是不影响画面的），还有更多操作也一样」。
   *
   *  所以反馈**只走这里**，不再靠 C.showBars()：
   *    · 绝对定位在 .pdstage 里，不参与布局 —— 画面尺寸、视频窗矩形一个像素都不动；
   *    · pointer-events:none —— 不挡单击 / 双击；
   *    · 视频窗压在 WebView2 下面，这块 HTML 是浮在画面上的（不会被原生窗盖住）。
   */
  var OSD_MS = 620;

  function osd(icon, text, big, ms, place) {
    var el = $('pdOsd');
    if (!el) return;
    var i = el.querySelector('.pdosd-i');
    var t = el.querySelector('.pdosd-t');
    if (i) i.innerHTML = icon || '';
    if (t) { t.textContent = text || ''; t.hidden = !text; }
    el.classList.toggle('big', !!big && !icon);
    el.classList.toggle('icon-only', !!icon && !text);
    /* 长按加速的倍速牌放上面（不糊在画面正中），其余 OSD 仍居中。 */
    el.classList.toggle('up', place === 'up');
    el.classList.add('on');
    clearTimeout(S.osdT);
    S.osdT = setTimeout(function () {
      var x = $('pdOsd');
      if (x) x.classList.remove('on');
    }, ms || OSD_MS);
  }

  function osdOff() {
    clearTimeout(S.osdT);
    S.osdT = 0;
    var el = $('pdOsd');
    if (el) el.classList.remove('on');
  }

  /* 音量推送：40ms 节流（不是防抖）—— 拖滑块、滚轮、方向键都要「边动边响」，
     中间的值合并，只发最后一次。参数是 mpv 的实际音量（0..100 × VOL_SCALE）。 */
  var volAt = 0, volT = 0, volWant = -1;
  function sendVolNow() {
    if (volWant < 0) return;
    var v = volWant;
    volWant = -1;
    volAt = Date.now();
    C.host('mh_player_cmd', 'volume', v).catch(function () { });
  }
  function pushVol(actual) {
    volWant = Math.max(0, Math.min(100 * VOL_SCALE, Number(actual) || 0));
    var wait = 40 - (Date.now() - volAt);
    if (wait <= 0) { sendVolNow(); return; }
    if (!volT) {
      volT = setTimeout(function () { volT = 0; sendVolNow(); }, wait);
    }
  }
  /** 键盘调音量时把滑块先挪到位（状态回来前也有反馈）。 */
  function volUI(actual) {
    var el = $('pdVol');
    if (!el) return;
    el.value = String(Math.max(0, Math.min(100, (Number(actual) || 0) / VOL_SCALE)));
    C.fill(el);
  }

  /** 现在是不是暂停态（起播预滚也算播放中，和 paint 里的判据一致）。 */
  function isPaused() {
    var s = S.st || {};
    return s.phase === 'paused' || s.phase === 'error' || !!s.ended;
  }


  return {
    tickNow: tickNow,
    smoothText: smoothText,
    paintTip: paintTip,
    reportProgress: reportProgress,
    paint: paint,
    tick: tick,
    say: say,
    osd: osd,
    osdOff: osdOff,
    sendVolNow: sendVolNow,
    pushVol: pushVol,
    volUI: volUI,
    isPaused: isPaused
  };
};
