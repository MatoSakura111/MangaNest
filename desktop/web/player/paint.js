/** 播放器子模块：paint.js 主状态绘制（从 player-dock.js 拆分）。
 *  辅助职责拆到同目录：paint-tip.js / paint-progress.js / paint-err.js / paint-osd.js / paint-vol.js，
 *  本文件负责组装并保持对外 window.MHPD_PAINT 返回结构不变。 */
window.MHPD_PAINT = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$;

  var TIP = window.MHPD_PAINT_TIP(C);
  var tickNow = TIP.tickNow, smoothText = TIP.smoothText, paintTip = TIP.paintTip;
  var PROGRESS = window.MHPD_PAINT_PROGRESS(C);
  var reportProgress = PROGRESS.reportProgress, flushProgress = PROGRESS.flushProgress,
      resetProgress = PROGRESS.resetProgress;
  C.reportProgress = reportProgress; C.flushProgress = flushProgress; C.resetProgress = resetProgress;
  var ERR = window.MHPD_PAINT_ERR(C);
  var paintErrBar = ERR.paintErrBar;
  var OSD = window.MHPD_PAINT_OSD(C);
  var say = OSD.say, osd = OSD.osd, osdOff = OSD.osdOff;
  var VOL = window.MHPD_PAINT_VOL(C);
  var sendVolNow = VOL.sendVolNow, pushVol = VOL.pushVol, volUI = VOL.volUI, cancelVol = VOL.cancelVol;

  /* --------------------------------------------------------------- 绘制 */

  /* 拍间脏检查小工具：一律和 DOM 现值实时比对，不用模块缓存 ——
     零缓存失效风险，DOM 重建后天然不会漏更新。
     paint() 每 300ms 全量跑一遍，未变化的文本/属性不再触发写操作与样式重算。 */
  function setText(el, str) {
    if (el && el.textContent !== str) el.textContent = str;
  }
  function setAttr(el, name, val) {
    if (el && el.getAttribute(name) !== val) el.setAttribute(name, val);
  }
  function setBool(el, name, on) {
    if (el && el[name] !== !!on) el[name] = !!on;
  }
  /* 图标：innerHTML 已与目标 SVG 一致就不再往下问（C.icon 自己也有 __ic 去重）。 */
  function setIcon(el, svg) {
    if (!el || el.innerHTML === svg) return;
    C.icon(el, svg);
  }

  /* 播放掉帧降档建议浮窗（D10：不抢焦点、不挡画面、5 秒自动淡出、同集同档不反复弹）。 */
  var degradeEl = null;
  var degradeTimer = 0;
  function closeDegradeAsk(fp) {
    if (degradeTimer) { clearTimeout(degradeTimer); degradeTimer = 0; }
    var el = degradeEl;
    degradeEl = null;
    if (el && el.parentNode) el.parentNode.removeChild(el);
    if (fp && S.st) S.degradeClosedFp = fp;
  }
  function paintDegradeAsk(s) {
    var ask = s && s.degradeAsk;
    var epKey = String((s && (s.file || s.path || s.url || s.title)) || '');
    /* 已弹出的浮窗不因单拍 health/degradeAsk 抖动消失，只等 5s 淡出、手动关闭或切档/切集/播完。 */
    if (degradeEl && (String(s.frameMode || 'off') === 'off' || s.ended || degradeEl.getAttribute('data-ep') !== epKey)) {
      closeDegradeAsk('');
    }
    if (!ask || s.health !== 'bad' || String(s.frameMode || 'off') === 'off') return;
    var fp = String(ask.workH) + '|' + epKey;
    if (degradeEl && degradeEl.getAttribute('data-fp') === fp) return;
    if (S.degradeClosedFp === fp) return;
    if (degradeEl) closeDegradeAsk('');
    var el = document.createElement('div');
    el.className = 'pd-degrade-ask';
    el.setAttribute('data-fp', fp);
    el.setAttribute('data-ep', epKey);
    el.innerHTML = '<div class="pdda-h"><b>播放掉帧，建议调整增强</b>'
      + '<button type="button" class="pdda-x" aria-label="关闭">×</button></div>'
      + '<div class="pdda-b"></div>'
      + '<div class="pdda-a"><button type="button" class="primary small pdda-go"></button></div>';
    el.querySelector('.pdda-b').textContent = ask.off
      ? '当前档位跑不满，建议先关闭插帧。'
      : '当前 ' + (Number(ask.current) || '原画') + 'p 跑不满，建议降到 ' + ask.workH + 'p。';
    var go = el.querySelector('.pdda-go');
    go.textContent = ask.off ? '关闭插帧' : ('降到 ' + ask.workH + 'p');
    function dismiss() {
      closeDegradeAsk(fp);
    }
    el.querySelector('.pdda-x').onclick = dismiss;
    go.onclick = function () {
      if (typeof C.setEnh === 'function') {
        if (ask.off) C.setEnh({ mode: 'off' });
        else C.setEnh({ height: Number(ask.workH) });
      }
      dismiss();
    };
    var host = (S.root && S.root.appendChild) ? S.root : document.body;
    host.appendChild(el);
    degradeEl = el;
    requestAnimationFrame(function () { if (degradeEl === el) el.classList.add('show'); });
    degradeTimer = setTimeout(dismiss, 5000);
  }

  /** 集身份：sessionSeq 优先，否则媒体键 + 队列下标（04A）。 */
  function epIdentity(s) {
    if (!s) return '';
    if (s.sessionSeq !== undefined && s.sessionSeq !== null) return String(s.sessionSeq);
    return String(s.media || s.path || s.url || '') + '#' + (S.queue ? S.queue.index : 0);
  }
  /** 当前集身份：优先取队列项，否则取最近一拍的集身份。 */
  function currentIdentity() {
    var q = S.queue;
    var it = q && q.items && q.items[q.index];
    if (it && it.identity) return String(it.identity);
    return String(S.currentEpIdentity || '');
  }

  function paint(s, gen) {
    if (!s || typeof s !== 'object') return;
    /* PL-02：过期代次的 state 一律丢弃，不得写 S.st / 不得触发上报。 */
    if (gen !== undefined && gen !== null && gen !== S.mediaGen) return;
    if (!S.open && gen !== undefined && gen !== null) return;
    /* 04A：切集在飞期间，身份不匹配的旧集 state 直接丢弃（不触碰 lastEnded/advancePending）。 */
    var ident = epIdentity(s);
    var curIdent = currentIdentity();
    var pendingMatch = !!S.advancePending && (!curIdent || ident === curIdent);
    if (typeof PROGRESS.isStaleState === 'function' && PROGRESS.isStaleState(s)) return;
    if (S.advancePending && !pendingMatch && ident) return;
    S.st = s;
    if (S.advancePending && pendingMatch) {
      /* 新集首拍且身份匹配：解锁并初始化 lastEnded。 */
      S.advancePending = false;
      S.switchReason = '';
      S.lastEnded = !!s.ended;
    }
    if (ident) S.currentEpIdentity = ident;
    if ((gen === undefined || gen === null) && typeof PROGRESS.buildSnapshot === 'function') {
      /* 外部直接调 paint：冻结同一拍 snapshot，不读陈旧 S.st 之外的上下文。 */
      PROGRESS.buildSnapshot({ gen: S.mediaGen });
    }
    paintDegradeAsk(s);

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
    /* 片尾自动下一集：只在 ended 由 false 变 true 那一拍触发一次（04A）：
       必须同代次 + 同集身份 + 无切集在飞；触发时先置锁再排队。 */
    if (ended && !S.lastEnded && !S.advancePending) {
      S.advancePending = true;
      S.lastEnded = true;
      reportProgress(true, true);
      /* 「留在本集」后本集不再自动连播（换集时 goQueue 清零）。 */
      if (!S.stayOnEp && C.queueHas() && S.queue.index < S.queue.items.length - 1) {
        var advGen = S.mediaGen;
        setTimeout(function () {
          if (advGen !== S.mediaGen || !S.advancePending) return;
          if (typeof C.requestAdvance === 'function') C.requestAdvance('ended');
          else C.stepQueue(1);
        }, 0);
      } else {
        S.advancePending = false;
      }
    } else if (s.phase === 'playing') {
      reportProgress(false, false);
    } else if (!S.advancePending) {
      S.lastEnded = ended;
    }
    /* 起播阶段只认后端 phase：opening/loading 时 mpv 的 pause 也是 true，
       但这一拍是"正在起播"，不该把按钮画成暂停。 */
    var paused = s.phase === 'paused' || s.phase === 'error' || ended;
    /* 暂停时方向键只步进、不进长按（见 web/player/input.js）。 */
    if (C.INPUT) C.fireInput(C.INPUT.setPaused(paused));
    var playEl = $('pdPlay');
    if (playEl) {
      setIcon(playEl, paused ? ICON.play : ICON.pause);
      setAttr(playEl, 'aria-label', paused ? '播放' : '暂停');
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
        if (S.lastSeekFlushPos !== S.optPos && typeof flushProgress === 'function') {
          S.lastSeekFlushPos = S.optPos;
          flushProgress('seek');
        }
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
    if ($('pdTime') && !S.dragSeek) setText($('pdTime'), C.fmt(pos) + ' / ' + C.fmt(dur));
    var seek = $('pdSeek');
    if (seek && !S.dragSeek) {
      setBool(seek, 'disabled', dur <= 0);
      var seekMax = dur > 0 ? String(dur) : '1000';
      var seekVal = dur > 0 ? String(Math.min(pos, dur)) : '0';
      var seekDirty = false;
      if (seek.max !== seekMax) { seek.max = seekMax; seekDirty = true; }
      if (seek.value !== seekVal) { seek.value = seekVal; seekDirty = true; }
      /* --fill / --p-num 只在数值真变了才重算，暂停时整拍零样式写入；
         但首次绘制（或 DOM 重建后）即使 max/value 恰与初始属性相同也必须初始化一次。 */
      if (seekDirty || !seek.__pdFilled) {
        C.fill(seek);
        seek.__pdFilled = true;
      }
    }
    C.paintChaptersAndSkip(s, pos, dur);
    C.paintNextCard(s, pos, dur);
    C.maybeRestoreSeriesPrefs(s);
    var vol = Number(s.volume);
    var volEl = $('pdVol');
    if (volEl && !isNaN(vol) && !S.volDragging) {
      var volVal = String(Math.max(0, Math.min(100, vol / C.VOL_SCALE)));
      if (volEl.value !== volVal) {
        volEl.value = volVal;
        C.fill(volEl);
        volEl.__pdFilled = true;
      } else if (!volEl.__pdFilled) {
        C.fill(volEl);
        volEl.__pdFilled = true;
      }
    }
    var fullEl = $('pdFull');
    if (fullEl) {
      setIcon(fullEl, S.full ? ICON.exit : ICON.full);
      setAttr(fullEl, 'aria-label', S.full ? '退出全屏' : '全屏');
    }
    if ($('pdPrev') || $('pdNext')) {
      var has = C.queueHas();
      var atFirst = !has || S.queue.index <= 0;
      var atLast = !has || S.queue.index >= S.queue.items.length - 1;
      setBool($('pdPrev'), 'disabled', atFirst);
      setBool($('pdNext'), 'disabled', atLast);
    }
    C.paintQueueBtn();
    var muteEl = $('pdMute');
    if (muteEl) {
      setIcon(muteEl, s.mute ? ICON.mute : ICON.vol);
      setAttr(muteEl, 'aria-label', s.mute ? '取消静音' : '静音');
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
      setBool(subs, 'hidden', false);
      subs.classList.toggle('on', subOn);
      setAttr(subs, 'aria-label', subOn ? '字幕轨（开）' : '字幕轨');
    }
    var audio = $('pdAudio');
    if (audio) {
      setBool(audio, 'hidden', audN <= 1);
      audio.classList.toggle('on', audioOn);
      setAttr(audio, 'aria-label', audN > 1 ? ('音轨 · ' + audN + ' 条') : '音轨');
    }

    var mode = String(s.frameMode || (s.frameGen ? 'rife' : 'off'));
    var sr = !!s.superRes;
    /* 2026-11-25：不再有"片源够清晰就跳过超分"。开着就挂；只有挂载失败
       （srActive === false）时才不在按钮上写档位。 */
    var srOn = (s.height > 0 && s.srActive === false) ? false : sr;
    if ($('pdEnh')) {
      if (window.MHWEB) {
        $('pdEnh').classList.remove('on', 'risky');
        setText($('pdEnhLabel'), '外观');
        setAttr($('pdEnh'), 'aria-label', '栏外观');
        setAttr($('pdEnh'), 'title', '栏不透明度与底色');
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
            + (mode !== 'off' && srOn ? ' + ' : '')
            + (srOn ? String(s.tier || 'm').toUpperCase() : '')
          : '增强';
        setText($('pdEnhLabel'), enhLabel);
        setAttr($('pdEnh'), 'aria-label',
          '画质增强：' + (mode === 'off' ? '不插帧' : C.modeLabel(mode)) + ' · Anime4K '
          + (srOn ? String(s.tier || 'm').toUpperCase() : (sr ? '未挂上' : '关'))
          + (ulOn ? '（UL 档不推荐使用）' : ''));
        setAttr($('pdEnh'), 'title', (sr && !srOn)
          ? 'Anime4K 着色器没挂上（检查插件目录 / mpv 日志）'
          : ulOn
            ? 'UL 档不推荐使用：最吃 GPU，4K 片源容易掉帧。要清晰选 L，要稳选 M。'
            : '增强侧边栏：插帧 / Anime4K 超分，栏不透明度与底色也在里面');
      }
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
    /* 播到一半等缓存：后端 paused-for-cache 为真时 phase 通常还是 playing，
       断流自愈/退化时也可能落到 buffering。和起播 loading 分开 ——
       视频窗保持可见，只在画面里露三点。 */
    var buffering = !loading && !err && s.buffering === true
      && (s.phase === 'playing' || s.phase === 'buffering');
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
    /* 位置跟随交给 watchLoop（rAF 每帧对账）；这里只管状态。
       PL-02：起调捕获代次，resolve 时旧代次/已关闭/无状态一律丢弃。 */
    var gen = S.mediaGen;
    C.host('mh_player_state').then(function (s) {
      if (gen !== S.mediaGen || !S.open) return;
      paint(s, gen);
    }).catch(function (e) { if (window.console && console.warn) console.warn('[player] tick 取状态失败：' + ((e && e.message) || e)); });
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
    flushProgress: flushProgress,
    resetProgress: resetProgress,
    buildSnapshot: PROGRESS.buildSnapshot,
    mergePos: PROGRESS.mergePos,
    epIdentity: epIdentity,
    currentIdentity: currentIdentity,
    paint: paint,
    tick: tick,
    say: say,
    osd: osd,
    osdOff: osdOff,
    sendVolNow: sendVolNow,
    pushVol: pushVol,
    volUI: volUI,
    cancelVol: cancelVol,
    isPaused: isPaused
  };
};
