/** 播放器弹幕匹配、加载与侧边栏设置 UI（从 player-dock.js 拆分）。 */
window.MHPD_DANMAKU_UI = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$;

  function currentEpisodeNo() {
    if (S.onsrc && Number(S.onsrc.ep) > 0) return Number(S.onsrc.ep);
    var title = String((S.st && S.st.title) || '');
    var m = title.match(/(?:S\d+E|第\s*|EP?\s*)0*(\d{1,3})/i);
    if (m) return Number(m[1]) || 1;
    if (S.queue && S.queue.items && S.queue.items.length) return S.queue.index + 1;
    return 1;
  }

  function cleanSeriesTitle(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/\s*[·•\-–—]\s*(?:第\s*\d+\s*[话話集回]|S\d+E\d+|EP?\s*\d+).*$/i, '');
    s = s.replace(/\s+(?:第\s*\d+\s*[话話集回]|S\d+E\d+|EP?\s*\d+).*$/i, '');
    s = s.replace(/^(?:\[[^\]]+\]\s*)+/, '');
    s = s.replace(/\.(?:mkv|mp4|avi|mov|webm|flv|ts|m4v)$/i, '');
    return s.trim();
  }

  function currentAnimeQuery() {
    var dm = seriesDmPref();
    if (dm) return String(dm.query).trim();
    if (S.onsrc && S.onsrc.title) return String(S.onsrc.title).trim();
    var t = cleanSeriesTitle((S.st && S.st.title) || '');
    return t || String((S.st && S.st.title) || '').trim();
  }

  /** 本番记住的弹幕匹配：`{ query, sid, source, at }`；没记住就是 null。
   *  键由 seriesKeyOf 归一化，本地目录名与在线番名同一套，换集不会丢。 */
  function seriesDmPref() {
    if (!window.MHPlayerExtras) return null;
    var key = C.currentSeriesKey();
    if (!key) return null;
    var dm = window.MHPlayerExtras.getSeriesPref(key).dm;
    if (!dm || typeof dm !== 'object') return null;
    return String(dm.query || '').trim() ? dm : null;
  }

  /** 手动匹配成功才写：自动匹配每次都可能是"碰巧对"，不许它锁死本番。 */
  function rememberDmMatch(query, r) {
    var key = C.currentSeriesKey();
    if (!window.MHPlayerExtras || !key) return;
    window.MHPlayerExtras.patchSeriesPref(key, {
      dm: {
        query: String(query || '').trim(),
        sid: Number(r && r.sid) || 0,
        source: String((r && r.sidSource) || ''),
        at: Date.now()
      }
    });
  }

  /** sid 失效（被删 / 改号 / 集号越界）：只清 sid，保留 query，下次自动重搜。 */
  function forgetDmSid() {
    var dm = seriesDmPref();
    var key = C.currentSeriesKey();
    if (!dm || !key || !window.MHPlayerExtras) return;
    window.MHPlayerExtras.patchSeriesPref(key, {
      dm: { query: dm.query, sid: 0, source: '', at: Date.now() }
    });
  }

  /** 清除本番的弹幕匹配并立刻回到自动匹配。 */
  function clearDmPref() {
    var key = C.currentSeriesKey();
    if (!window.MHPlayerExtras || !key) return;
    window.MHPlayerExtras.patchSeriesPref(key, { dm: null });
    S.dmKey = '';
    loadDanmaku(false);
    if (S.menu === 'dm') { S.menuSig = C.menuSig(); C.renderMenu(); }
  }

  function currentDmMediaKey(s) {
    if (S.onsrc && S.onsrc.title) {
      return 'on:' + String(S.onsrc.title).trim() + '#' + String(S.onsrc.ep || '');
    }
    var p = String((s && (s.media || s.path)) || '').trim();
    var t = String((s && s.title) || '').trim();
    return (p || t) ? ('loc:' + (p || t)) : '';
  }

  function resetDmPlaybackGate(clearStage) {
    S.dmStarted = false;
    S.dmAnchorPos = -1;
    if (S.dmProbeT) { clearTimeout(S.dmProbeT); S.dmProbeT = 0; }
    if (clearStage && S.dm) S.dm.hold(0);
  }

  function resetDanmakuForMedia(clearLast) {
    S.dmReqSeq += 1;
    S.dmKey = '';
    S.dmLoading = false;
    S.dmErr = '';
    if (clearLast) S.dmLastMedia = '';
    resetDmPlaybackGate(false);
    if (S.dm) {
      S.dm.hold(0);
      S.dm.clearData();
    }
    paintDmChip();
    if (S.menu === 'dm') { S.menuSig = C.menuSig(); C.renderMenu(); }
  }

  function syncDmStatusNodes() {
    var sub = $('pdDmStatus');
    var badge = $('pdMenuBadge');
    var retry = $('pdDmRetry');
    var showErr = !!(S.dmErr && !S.dmLoading);
    var statusTxt = S.dmLoading ? '正在匹配弹幕…'
      : (S.dm && S.dm.items.length ? (S.dm.items.length + ' 条 · ' + (S.dm.source || '已载入'))
        : (S.dmErr || '未加载弹幕'));
    if (sub) {
      sub.textContent = statusTxt;
      sub.classList.toggle('bad', showErr);
    }
    if (retry) {
      retry.hidden = !showErr;
      retry.disabled = !!S.dmLoading;
    }
    if (badge && S.menu === 'dm') {
      badge.textContent = S.dmLoading ? '匹配中…'
        : (S.dm && S.dm.items.length ? (S.dm.items.length + ' 条') : (S.dm && S.dm.cfg.enabled ? '已开' : '已关'));
      badge.classList.toggle('on', !!(S.dm && S.dm.cfg.enabled));
    }
  }

  function loadDanmaku(force, customQuery) {
    if (!S.dm) return;
    var s = S.st || {};
    var query = String(customQuery || currentAnimeQuery() || '').trim();
    var path = String(s.media || s.path || '').trim();
    if (!query && !path) return;
    var ep = Math.max(1, Number(currentEpisodeNo()) || 1);
    /* 缓存键要带默认弹幕源偏好：切源后同一番同一集要重新取对应源的池。 */
    var prefKey = (S.dm && S.dm.cfg && S.dm.cfg.sourcePref) || 'auto';
    var key = query + '#' + ep + '#' + (s.kind === 'url' ? 'url' : path) + '#' + prefKey;
    if (!force && !customQuery && key === S.dmKey && !S.dmLoading) return;
    /* 记住的 sid 只在自动匹配时带上；手动匹配是重新搜番，不吃旧 sid。 */
    var dmPref = customQuery ? null : seriesDmPref();
    var sentSid = (dmPref && Number(dmPref.sid) > 0) ? Number(dmPref.sid) : 0;
    var seq = ++S.dmReqSeq;
    S.dmKey = key;
    S.dmLoading = true;
    S.dmErr = '';
    var prevTitle = S.dm.meta && S.dm.meta.title ? cleanSeriesTitle(S.dm.meta.title) : '';
    if (customQuery || (prevTitle && cleanSeriesTitle(query) && prevTitle !== cleanSeriesTitle(query))) {
      S.dm.clearData();
    }
    if (S.menu === 'dm') {
      if ($('pdDmQuery') && document.activeElement === $('pdDmQuery')) syncDmStatusNodes();
      else { S.menuSig = C.menuSig(); C.renderMenu(); }
    }
    var url = '/api/anime/danmaku?title=' + encodeURIComponent(query)
      + '&ep=' + encodeURIComponent(String(ep))
      + (s.kind !== 'url' && path ? ('&path=' + encodeURIComponent(path)) : '')
      + (sentSid ? ('&sid=' + sentSid + '&source=' + encodeURIComponent(String(dmPref.source || ''))) : '')
      + ((S.dm && S.dm.cfg && S.dm.cfg.sourcePref && S.dm.cfg.sourcePref !== 'auto')
        ? ('&prefer=' + encodeURIComponent(S.dm.cfg.sourcePref)) : '')
      + (force ? '&force=1' : '');
    var timeoutId = 0;
    var timeoutP = new Promise(function (_, reject) {
      timeoutId = setTimeout(function () { reject(new Error('弹幕拉取超时，可手动匹配或稍后重试')); }, 22000);
    });
    Promise.race([C.getJSON(url), timeoutP]).then(function (r) {
      clearTimeout(timeoutId);
      if (seq !== S.dmReqSeq) return;
      S.dmLoading = false;
      if (!S.open || !S.dm) return;
      var hasMatchedEp = !!(r && Object.prototype.hasOwnProperty.call(r, 'matchedEp'));
      var matchedEp = (hasMatchedEp && r.matchedEp !== null && r.matchedEp !== undefined)
        ? (Number(r.matchedEp) || 0) : 0;
      /* SRC-02/SRC-05：后端返回 matchedEp 与请求集号不一致/为空时绝不显示别集弹幕，
         也不把失败或空结果留成已加载缓存（清空 S.dmKey 以免后续重试被跳过）。 */
      var epMismatch = hasMatchedEp && (matchedEp <= 0 || matchedEp !== ep);
      if (r && r.ok !== false && epMismatch) {
        S.dmKey = '';
        S.dm.clearData();
        S.dmErr = '该集未匹配到弹幕（弹幕源集号不一致）';
        if (sentSid) forgetDmSid();
        C.say('该集未匹配到弹幕，未显示其他集的弹幕', 3200);
      } else if (r && r.ok !== false && Array.isArray(r.items)) {
        S.dm.setData(r.items, r.source || '', {
          title: r.title || query,
          ep: matchedEp > 0 ? matchedEp : (Number(r.ep) || ep)
        });
        if (!r.items.length) {
          S.dmKey = '';
          S.dmErr = '该集未匹配到弹幕/暂无弹幕';
          if (sentSid) forgetDmSid();
          C.say('该集未匹配到弹幕/暂无弹幕，可在弹幕面板手动搜番或加载本地 XML', 3200);
        } else if (customQuery) {
          rememberDmMatch(query, r);
          C.say('已记住本番的弹幕匹配', 2200);
        } else {
          C.say('已加载弹幕 ' + r.items.length + ' 条（' + (r.source || '') + '）', 2600);
        }
      } else {
        S.dmKey = '';
        S.dm.clearData();
        S.dmErr = (r && r.error) || '弹幕拉取失败';
        if (sentSid) forgetDmSid();
      }
      paintDmChip();
      if (S.menu === 'dm') {
        if ($('pdDmQuery') && document.activeElement === $('pdDmQuery')) syncDmStatusNodes();
        else { S.menuSig = C.menuSig(); C.renderMenu(); }
      }
    }).catch(function (err) {
      clearTimeout(timeoutId);
      if (seq !== S.dmReqSeq) return;
      S.dmLoading = false;
      S.dmKey = '';
      S.dmErr = String((err && err.message) || err || '弹幕拉取失败');
      if (sentSid) forgetDmSid();
      paintDmChip();
      if (S.menu === 'dm') {
        if ($('pdDmQuery') && document.activeElement === $('pdDmQuery')) syncDmStatusNodes();
        else { S.menuSig = C.menuSig(); C.renderMenu(); }
      }
    });
  }

  function toggleDanmaku(forceNext, fromSwitch) {
    if (!S.dm) return;
    var next = typeof forceNext === 'boolean' ? forceNext : !S.dm.cfg.enabled;
    S.dm.setConfig({ enabled: next });
    paintDmChip();
    C.osd(ICON.dm, next ? '弹幕 开' : '弹幕 关');
    if (next && !S.dm.items.length && !S.dmLoading) loadDanmaku(false);
    if (S.menu === 'dm') {
      S.menuSig = C.menuSig();
      var sw = $('pdDmSwitch');
      if (sw) {
        if (!fromSwitch) sw.checked = next;
        syncDmStatusNodes();
      } else {
        C.renderMenu();
      }
    }
  }

  function paintDmChip() {
    var b = $('pdDmBtn');
    if (!b || !S.dm) return;
    var on = !!S.dm.cfg.enabled;
    b.classList.toggle('on', on);
    b.setAttribute('aria-label', on ? '弹幕（开）' : '弹幕（关）');
  }

  function pickLocalDanmakuFile() {
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.xml,.json';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (inp.parentNode) inp.parentNode.removeChild(inp);
      if (!f || !S.dm || !window.MHDanmaku) return;
      f.text().then(function (txt) {
        var parsed = window.MHDanmaku.parseDanmakuText(txt);
        if (!parsed.length) { C.say('未能识别该弹幕文件格式', 3000); return; }
        S.dmReqSeq += 1;
        S.dmLoading = false;
        S.dmErr = '';
        S.dm.setConfig({ enabled: true });
        S.dm.setData(parsed, '本地 · ' + f.name, { title: currentAnimeQuery(), ep: currentEpisodeNo() });
        paintDmChip();
        C.say('已载入本地弹幕 ' + parsed.length + ' 条', 2600);
        if (S.menu === 'dm') { S.menuSig = C.menuSig(); C.renderMenu(); }
      }).catch(function () { C.say('读取弹幕文件失败', 3000); });
    };
    inp.click();
  }

  function renderDanmakuMenu(box) {
    if (!S.dm && window.MHDanmaku && $('pdDm')) S.dm = window.MHDanmaku.create($('pdDm'));
    if (!S.dm) return;
    var cfg = S.dm.cfg;
    var statusTxt = S.dmLoading ? '正在匹配弹幕…'
      : (S.dm.items.length ? (S.dm.items.length + ' 条 · ' + (S.dm.source || '已载入'))
        : (S.dmErr || '未加载弹幕'));

    var c1 = C.card(box, '弹幕开关与来源');
    C.switchRow(c1, '显示弹幕', statusTxt, cfg.enabled, function (on) { toggleDanmaku(on, true); }, {
      inputId: 'pdDmSwitch',
      subId: 'pdDmStatus',
      subTone: S.dmErr && !S.dmLoading ? 'bad' : ''
    });
    // 把状态文字与重试按钮放同一行，点击重试时阻止 label 误切弹幕开关。
    var dmSub = $('pdDmStatus');
    if (dmSub && dmSub.parentNode) {
      var dmLine = document.createElement('span');
      dmLine.className = 'pddm-status';
      dmSub.parentNode.replaceChild(dmLine, dmSub);
      dmLine.appendChild(dmSub);
      var dmRetry = document.createElement('button');
      dmRetry.type = 'button';
      dmRetry.id = 'pdDmRetry';
      dmRetry.className = 'pddm-retry';
      dmRetry.textContent = '重试';
      dmRetry.hidden = !(S.dmErr && !S.dmLoading);
      dmRetry.disabled = !!S.dmLoading;
      dmRetry.onclick = function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!S.dmLoading) loadDanmaku(true);
      };
      dmLine.appendChild(dmRetry);
    }

    /* 默认弹幕源：不同地区源的弹幕观感不同，让用户自己选；改了立刻按新源重拉。 */
    var srcRow = document.createElement('div');
    srcRow.className = 'pddm-src';
    var srcLab = document.createElement('span');
    srcLab.textContent = '默认弹幕源';
    var srcSel = document.createElement('select');
    srcSel.id = 'pdDmSource';
    srcSel.setAttribute('aria-label', '默认弹幕源');
    [['auto', '自动（聚合全部）'], ['dandan', '弹弹play'], ['bili', 'B站'], ['gamer', '巴哈'], ['animeko', 'Animeko']]
      .forEach(function (pair) {
        var o = document.createElement('option');
        o.value = pair[0];
        o.textContent = pair[1];
        srcSel.appendChild(o);
      });
    srcSel.value = cfg.sourcePref || 'auto';
    srcSel.onchange = function () {
      S.dm.setConfig({ sourcePref: srcSel.value });
      S.menuSig = C.menuSig();
      /* 切默认源走缓存/预烤分源池即可，不能带 force 把预烤跳过改走实时联网。 */
      loadDanmaku(false);
    };
    srcRow.append(srcLab, srcSel);
    c1.appendChild(srcRow);

    var row = document.createElement('div');
    row.className = 'pddm-search';
    var inp = document.createElement('input');
    inp.id = 'pdDmQuery';
    inp.type = 'text';
    inp.placeholder = '输入番名重新匹配…';
    var curQuery = currentAnimeQuery();
    var metaTitle = (S.dm.meta && S.dm.meta.title && S.dm.items.length) ? String(S.dm.meta.title) : '';
    inp.value = metaTitle || curQuery || '';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = S.dmLoading ? '匹配中' : '匹配';
    btn.disabled = !!S.dmLoading;
    var doSearch = function () {
      var q = inp.value.trim();
      if (!q) return;
      if (!S.dm.cfg.enabled) S.dm.setConfig({ enabled: true });
      paintDmChip();
      /* 手动匹配也是换番名查询，先吃预烤/缓存，未命中后端再联网；不要强制跳过预烤。 */
      loadDanmaku(false, q);
    };
    btn.onclick = doSearch;
    inp.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); doSearch(); }
    });
    row.append(inp, btn);
    c1.appendChild(row);
    /* 记住的匹配词挂在搜索框下面：一眼看出现在吃的是哪条，清掉就回到自动匹配。 */
    var dmMemo = seriesDmPref();
    if (dmMemo) {
      var memo = document.createElement('div');
      memo.className = 'pddm-memo';
      var memoTxt = document.createElement('span');
      memoTxt.textContent = '已为本番记住：' + dmMemo.query;
      var memoClr = document.createElement('button');
      memoClr.type = 'button';
      memoClr.textContent = '清除';
      memoClr.onclick = function () { clearDmPref(); };
      memo.append(memoTxt, memoClr);
      c1.appendChild(memo);
    }
    C.opt(c1, '导入本地弹幕', '', false, pickLocalDanmakuFile, {
      icon: ICON.upload, badges: ['XML', 'JSON'], nav: true
    });

    var c2 = C.card(box, '显示样式');
    C.sliderRow(c2, '透明度', Math.round(cfg.opacity * 100), 20, 100, 5, function (v) { return v + '%'; },
      function (v) { S.dm.setConfig({ opacity: v / 100 }); }, { aria: '弹幕透明度' });
    C.sliderRow(c2, '速度', Math.round(cfg.speed * 100), 60, 160, 10, function (v) { return (v / 100).toFixed(1) + '×'; },
      function (v) { S.dm.setConfig({ speed: v / 100 }); }, { aria: '弹幕速度' });
    C.sliderRow(c2, '字号', Math.round(cfg.fontScale * 100), 70, 140, 5, function (v) { return v + '%'; },
      function (v) { S.dm.setConfig({ fontScale: v / 100 }); }, { aria: '弹幕字号' });

    var areaNames = [[0.25, '1/4 屏'], [0.5, '半屏'], [0.78, '避让字幕'], [1.0, '满屏']];
    var curAreaLabel = '避让字幕';
    areaNames.forEach(function (pair) { if (Math.abs(cfg.area - pair[0]) < 0.08) curAreaLabel = pair[1]; });
    var c3 = C.card(box, '显示区域', curAreaLabel);
    var areaValEl = c3.parentNode ? c3.parentNode.querySelector('.pdsec-v') : null;
    var seg = document.createElement('div');
    seg.className = 'pdseg pdseg4';
    var areaBtns = [];
    areaNames.forEach(function (pair) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = pair[1];
      b.className = Math.abs(cfg.area - pair[0]) < 0.08 ? 'on' : '';
      b.onclick = function () {
        S.dm.setConfig({ area: pair[0] });
        areaBtns.forEach(function (item) { item.el.classList.toggle('on', item.val === pair[0]); });
        if (areaValEl) areaValEl.textContent = pair[1];
        S.menuSig = C.menuSig();
      };
      areaBtns.push({ el: b, val: pair[0] });
      seg.appendChild(b);
    });
    c3.appendChild(seg);
    C.switchRow(c3, '防重叠', '轨道满时自动过滤溢出弹幕', cfg.antiOverlap !== false, function (on) {
      S.dm.setConfig({ antiOverlap: on });
      S.menuSig = C.menuSig();
    });
    C.switchRow(c3, '屏蔽底部弹幕', '避免遮挡底部字幕', cfg.shieldBottom, function (on) {
      S.dm.setConfig({ shieldBottom: on });
      S.menuSig = C.menuSig();
    });
  }


  return {
    currentDmMediaKey: currentDmMediaKey,
    resetDmPlaybackGate: resetDmPlaybackGate,
    resetDanmakuForMedia: resetDanmakuForMedia,
    syncDmStatusNodes: syncDmStatusNodes,
    loadDanmaku: loadDanmaku,
    toggleDanmaku: toggleDanmaku,
    paintDmChip: paintDmChip,
    renderDanmakuMenu: renderDanmakuMenu
  };
};
