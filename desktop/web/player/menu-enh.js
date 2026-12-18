/** 播放器画质增强菜单（超分 / 插帧）与配置下发（从 player-dock.js 拆分）。 */
window.MHPD_ENH = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, A = C.A;
  var ENH_POLL = 0;

  var FRAME_MODES = [
    { k: 'off', label: '关', hint: '不插帧' },
    { k: 'cpu', label: 'CPU', hint: 'CPU 块匹配（mvtools，纯 C）：不吃显卡，建议 720p' },
    { k: 'rife', label: 'GPU', hint: 'RIFE 神经网络（原生 vf_rife，主要吃显卡）' }
  ];

  function frameMode() {
    var m = String((S.st && S.st.frameMode) || 'off');
    for (var i = 0; i < FRAME_MODES.length; i++) if (FRAME_MODES[i].k === m) return m;
    /* 老配置可能吐 mvt / 60 / 120 / display：mvt 是 CPU 档，迁到 cpu；
       混帧三档按 GPU 处理，别显示成"关"让人以为档位丢了。 */
    if (m === 'mvt') return 'cpu';
    if (m === '60' || m === '120' || m === 'display') return 'rife';
    return 'off';
  }

  function modeLabel(m) {
    for (var i = 0; i < FRAME_MODES.length; i++) {
      if (FRAME_MODES[i].k === m) return FRAME_MODES[i].label;
    }
    return '关';
  }

  /* 补帧工作分辨率原画 / 1080p / 720p。
     默认原画 —— 降分辨率是用户为了换帧率主动做的取舍，不能由程序替他决定
     （「我不允许做任何限制，用户自己用不了自己会降低档位或者直接
     不开」）。720p 会把画面交给 Anime4K / mpv 放大，抽屉里如实说明。 */
  var FRAME_HEIGHTS = [
    { k: 0, label: '原画', hint: '不缩放，画质最好；4K 源很吃显卡' },
    { k: 1080, label: '1080p', hint: '4K 源先降到 1080p 再补，省一半显存' },
    { k: 720, label: '720p', hint: '最省显卡；画面会放大，细节有损失' }
  ];

  function heightOf() {
    var h = Number(S.st && S.st.frameHeight);
    return (h === 1080 || h === 720) ? h : 0;
  }

  function heightLabel(h) {
    for (var i = 0; i < FRAME_HEIGHTS.length; i++) {
      if (FRAME_HEIGHTS[i].k === h) return FRAME_HEIGHTS[i].label;
    }
    return '原画';
  }

  function renderEnh(box) {
    /* 重画前先停旧轮询：下面会根据当前 job 重新起，避免写进已脱离 DOM 的旧按钮。 */
    if (ENH_POLL) { clearInterval(ENH_POLL); ENH_POLL = 0; }
    if (window.MHWEB) { C.renderLook(box); return; }
    var mode = frameMode();
    var sr = !!(S.st && S.st.superRes);
    var tier = String((S.st && S.st.tier) || 'm').toLowerCase();
    var h = heightOf();
    var p = S.plugins || {};
    var vendor = Number(p.gpuVendor) || 0;
    var videoH = Number(S.st && S.st.videoHeight) || 0;
    var ulRisky = window.MHUL ? MHUL.risky(vendor, videoH) : true;

    var tiers = Array.isArray(p.tiers) && p.tiers.length ? p.tiers : ['s', 'm', 'l', 'vl', 'ul'];

    var mb = function (n) {
      n = Number(n) || 0;
      return (n / 1048576).toFixed(1) + ' MB';
    };

    var s1 = C.card(box, '补帧', mode === 'off' ? '已关' : (modeLabel(mode) + ' · ' + heightLabel(h)));
    var seg = document.createElement('div');
    seg.className = 'pdseg pdseg3';
    FRAME_MODES.forEach(function (m) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = m.label;
      b.className = m.k === mode ? 'on' : '';
      b.title = m.hint || '';
      /* 只判文件在不在，不判显卡强弱。缺引擎时挂 vf 会让整集播不出来。 */
      if (m.k === 'rife' && !p.rifeReady) {
        b.disabled = true;
        b.title = '插帧引擎未安装：点下面的下载入口';
      }
      if (m.k === 'cpu' && Array.isArray(p.rifeBackends) && p.rifeBackends.indexOf('mvt') < 0) {
        b.disabled = true;
        b.title = 'CPU 档需要 mvtools 包（引擎目录里的 mvt\\），当前没装';
      }
      b.onclick = function () { setEnh({ mode: m.k }); };
      seg.appendChild(b);
    });
    s1.appendChild(seg);

    /* 缺包才给下载入口。Intel 加速包只对 Intel 独显有意义 ——
       核显多装 100 MB 的 OpenVINO 换不来多少速度，走 ncnn 就行。
       独显按型号判（Arc A/B 系列带数字），"Arc Graphics" 是核显，不算。 */
    var recMissing = p.rifeBackendReason === 'ov-missing';
    var intelDgpu = Number(p.gpuVendor) === 0x8086
      && /\b[AB]\d{3}\b/.test(String(p.gpuName || ''));
    var needIntel = recMissing && intelDgpu;
    if (!p.rifeReady || needIntel) {
      var dl = document.createElement('button');
      dl.type = 'button';
      dl.className = 'pdopt';
      dl.textContent = !p.rifeReady ? '下载插帧包' : '下载 Intel 加速包（推荐）';
      var dtip = document.createElement('div');
      dtip.className = 'pdnote';
      s1.appendChild(dl);
      s1.appendChild(dtip);

      if (window.__mhBindEnhJob) {
        window.__mhBindEnhJob({
          btn: dl,
          backend: needIntel ? 'ov' : 'auto',
          onTimer: function (t) { ENH_POLL = t; },
          onStart: function () { dl.disabled = true; dtip.textContent = '正在开始下载…'; },
          onStartFail: function (msg) { dl.disabled = false; dtip.textContent = '没开始下载：' + msg; },
          onRunning: function (j) {
            dl.disabled = true;
            var who = j.backend === 'ov' ? 'Intel 加速包' : '插帧包';
            dtip.textContent = '正在下载' + who + ' ' + mb(j.done) + ' / ' + (j.total ? mb(j.total) : '?') + '…';
          },
          onError: function (j) { dl.disabled = false; dl.textContent = '重试下载'; dtip.textContent = '上次失败：' + j.error; },
          onDone: function (r) {
            dl.disabled = true;
            dtip.textContent = '已安装 ' + (r.version || '') + '，正在刷新…';
            C.getJSON('/api/anime/plugins').then(function (next) {
              if (next && next.ok !== false) S.plugins = next;
              if (S.menu === 'enh') C.renderMenu();
            }).catch(function () { });
          }
        });
      }
    }

    /* 工作分辨率只在插帧开着时出现：加小标让两排按钮一眼可区分。 */
    if (mode !== 'off') {
      var hsub = document.createElement('div');
      hsub.className = 'pdsub-t';
      hsub.textContent = '工作分辨率';
      s1.appendChild(hsub);

      var hseg = document.createElement('div');
      hseg.className = 'pdseg pdseg3';
      FRAME_HEIGHTS.forEach(function (o) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = o.label;
        b.className = o.k === h ? 'on' : '';
        b.title = o.hint;
        b.onclick = function () { setEnh({ height: o.k }); };
        hseg.appendChild(b);
      });
      s1.appendChild(hseg);
    }


    var s2 = C.card(box, 'Anime4K 超分', sr ? tier.toUpperCase() + ' 档' : '已关');
    /* 超分只有一排按钮：关 + 五档。选中即生效，不再单独占一行开关 ——
       同一件事摆两个入口，状态就会出现两种说法（"已关"和档位按钮同时亮）。 */
    var tseg = document.createElement('div');
    tseg.className = 'pdseg pdseg6';
    var offB = document.createElement('button');
    offB.type = 'button';
    offB.textContent = '关';
    offB.title = '不挂 Anime4K 着色器';
    offB.className = sr ? '' : 'on';
    offB.onclick = function () { setEnh({ super: false }); };
    tseg.appendChild(offB);
    tiers.forEach(function (k) {
      var key = String(k).toLowerCase();
      var on = key === tier && sr;
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = key.toUpperCase();
      /* UL 的红只按厂商 + 片源高给：i 卡 UL·i 不标红，N/A 4K 源才标红。
         不做自动禁用：拦着用户选不是我们的权力（不再使用 tier_for_height），
         选中后下面还有一行把代价说清楚。 */
      b.className = (on ? 'on' : '') + (key === 'ul' && ulRisky ? ' risky' : '');
      if (key === 'ul') {
        b.title = window.MHUL
          ? MHUL.hint(vendor, videoH)
          : 'UL 最吃 GPU，4K 片源上容易出现明显错时和卡顿。';
      }
      b.onclick = function () { setEnh({ tier: k, super: true }); };
      tseg.appendChild(b);
    });
    s2.appendChild(tseg);
    /* 选中 UL 后必须有一句人话把代价说出来，不能只有一个按钮。 */
    if (sr && tier === 'ul') {
      var ulNote = document.createElement('div');
      ulNote.className = 'pdnote' + (ulRisky ? ' bad' : '');
      ulNote.textContent = window.MHUL
        ? MHUL.hint(vendor, videoH)
        : 'UL 最吃 GPU，4K 片源上容易出现明显错时和卡顿。';
      s2.appendChild(ulNote);
    }

    /* 检测并切换：放进紧凑动作卡片，直观可识别。 */
    var sAct = C.card(box, '');
    var stBtn = C.opt(sAct, '检测并切换', '', false, null, {
      icon: ICON.spark,
      sub: '实测 CPU / GPU，自动配最佳档位',
      nav: true
    });
    stBtn.title = '用合成帧实测 CPU / GPU 引擎，直接切到适合当前片源的搭配';
    var stLabel = stBtn.querySelector('.pdopt-l');
    stBtn.onclick = function () {
      stBtn.disabled = true;
      if (stLabel) stLabel.textContent = '正在检测…';
      C.host('mh_player_selftest').then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '自检失败');
        var rec = r.recommend;
        if (!rec) throw new Error('没有拿到可用的搭配');
        setEnh({
          mode: rec.mode,
          height: rec.height,
          tier: rec.tier,
          super: rec.super !== false
        });
        var modeTxt = rec.mode === 'off' ? '不插帧'
          : (rec.mode === 'cpu' ? 'CPU' : 'GPU');
        if (window.toast) {
          toast('已切换：插帧 ' + modeTxt
            + (rec.height ? ' · ' + rec.height + 'p' : '')
            + ' · 超分 ' + String(rec.tier || 'm').toUpperCase(), 3200);
        }
        if (stLabel) stLabel.textContent = '已切换推荐档位';
        setTimeout(function () {
          stBtn.disabled = false;
          if (stLabel) stLabel.textContent = '检测并切换';
        }, 900);
      }).catch(function (e) {
        stBtn.disabled = false;
        if (stLabel) stLabel.textContent = '检测并切换';
        if (window.toast) toast((e && e.message) || '自检失败', 4200);
      });
    };

    /* 栏外观直接接在下方，无硬分隔线。 */
    C.renderLook(box);
  }

  function setEnh(patch) {
    var mode = patch.mode !== undefined ? patch.mode : frameMode();
    var superres = patch.super !== undefined ? !!patch.super : !!(S.st && S.st.superRes);
    var tier = patch.tier || (S.st && S.st.tier) || 'm';
    var h = patch.height !== undefined ? Number(patch.height) : heightOf();
    /* 同档重复点击不再重建 vf：上次重建的竞态就是花屏来源。
       超分未装时仍要走 install，不能只比参数。 */
    var cur = S.st || {};
    var hh = (h === 1080 || h === 720) ? h : 0;
    var curH = Number(cur.frameHeight || 0);
    curH = (curH === 1080 || curH === 720) ? curH : 0;
    if ((!superres || (S.plugins && S.plugins.superResInstalled))
        && String(mode) === String(cur.frameMode || 'off')
        && hh === curH
        && String(tier).toLowerCase() === String(cur.tier || 'm').toLowerCase()
        && superres === !!cur.superRes) {
      return Promise.resolve();
    }
    var chain = Promise.resolve();
    if (superres) {
      chain = C.postJSON('/api/anime/plugins/superres/install', { tier: tier }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || 'Anime4K 装不上');
        return r;
      });
    }
    chain = chain
      .then(function () {
        return C.host('mh_player_enhance', {
          mode: mode, super: superres, tier: String(tier).toLowerCase(),
          height: (h === 1080 || h === 720) ? h : 0
        });
      })
      .then(function () {
        C.say('画质增强：' + (mode === 'off' ? '不插帧' : modeLabel(mode))
          + (mode === 'off' ? '' : ' · ' + heightLabel(h))
          + ' · ' + (superres ? 'Anime4K ' + String(tier).toUpperCase() : '超分 关'), 2600);
        return C.getJSON('/api/anime/plugins').then(function (p) {
          if (p && p.ok !== false) S.plugins = p;
        }).catch(function () { });
      })
      .then(function () {
        if (S.menu === 'enh') { S.menuSig = C.menuSig(); C.renderMenu(); }
        C.tick();
      })
      .catch(function (e) {
        C.say('没改成：' + ((e && e.message) || e), 5000);
      });
    return chain;
  }

  function stopEnhPoll() {
    if (ENH_POLL) { clearInterval(ENH_POLL); ENH_POLL = 0; }
  }

  return {
    frameMode: frameMode,
    modeLabel: modeLabel,
    heightOf: heightOf,
    heightLabel: heightLabel,
    renderEnh: renderEnh,
    setEnh: setEnh,
    stopEnhPoll: stopEnhPoll
  };
};
