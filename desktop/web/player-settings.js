/* ============================================================================
   设置页里跟播放器有关的三块
   ----------------------------------------------------------------------------
   1. 外观 → 播放器：栏外观（不透明度 / 底色）。插帧、超分搬去了
      「设置 → 高级设置 → 动画画质」——「超分插帧不应该在这应该在
      高级设置中」。细档（S/M/L/VL）仍然在播放器的「增强」侧边栏里，
      三处读写同一份 config。
   2. 那份「动画画质」的两个总开关在本文件里接（`advFrame` / `advSuper`）。
   3. 外观 → 播放器：片尾连播卡开关（`pdNextCard`，默认开）。
   4. 外观 → 播放器：切标签小窗开关（`pdMini`，默认开）。
   5. 外观 → 播放器：停靠时左页默认收起开关（`pdPeekDefault`，默认开）。

   播放器那边是同一份控件（「增强」侧边栏底部，2026-11-25 起和个人化浮层
   合并成一条侧边栏），靠 `mh-pd-glass` 事件同步 —— 谁改谁写盘，
   另一边只跟随，不互相回调。
   ============================================================================ */
(function () {
  'use strict';

  /* 百分比 / auto|dark|light。默认 0%：和 player-dock.js 的 GLASS_DEF 同一个口径
     （2026-12-01 用户：「悬浮条默认不透明度为 0%」）。 */
  var GLASS_DEF = { a: 0, tone: 'auto' };

  function clampNum(v, lo, hi, def) {
    var n = Number(v);
    if (!isFinite(n)) n = def;
    return Math.min(hi, Math.max(lo, n));
  }

  function toneOf(v) {
    v = String(v || '').toLowerCase();
    return (v === 'dark' || v === 'light') ? v : 'auto';
  }

  /* ------------------------------------------------------ 一、栏外观（播放器栏）
     2026-11-25 第三版：滑块 0–100%，0 = 栏底整层不画（没有上下栏背景）。
     可读性不靠给栏底设下限 —— 那是上一版的做法，用户明确否掉了；
     现在由播放器画面上下缘的渐变遮罩兜底（和播放器「增强」侧边栏底部
     改的是同一份 config）。 */
  (function glass() {
    var a = document.getElementById('pdBarAlpha');
    var box = document.getElementById('pdBarTone');
    if (!a || !box) return;
    var aV = document.getElementById('valPdBarAlpha');
    var saveT = 0;
    var tone = GLASS_DEF.tone;

    function paint() {
      var min = Number(a.min || 0), max = Number(a.max || 100);
      var ratio = max > min ? Math.max(0, Math.min(1, (Number(a.value) - min) / (max - min))) : 0;
      a.style.setProperty('--p', (ratio * 100).toFixed(2) + '%');
      a.style.setProperty('--p-num', ratio.toFixed(4));
      if (aV) aV.textContent = Math.round(Number(a.value)) + '%';
      box.querySelectorAll('[data-tone]').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-tone') === tone);
      });
      if (window.SEG && typeof SEG.sync === 'function') SEG.sync(box);
    }
    function push(save) {
      paint();
      var pct = clampNum(a.value, 0, 100, GLASS_DEF.a);
      /* 播放器此刻开着就立刻变（它自己监听这个事件），关着就等下次打开读 config。 */
      document.dispatchEvent(new CustomEvent('mh-pd-glass', {
        detail: { a: pct / 100, tone: tone }
      }));
      if (!save) return;
      clearTimeout(saveT);
      saveT = setTimeout(function () {
        post('/api/config', { pdBarAlpha: pct / 100, pdBarTone: tone }).catch(function (e) {
          if (window.toast) toast('保存播放器栏外观失败：' + ((e && e.message) || e));
        });
      }, 240);
    }

    a.addEventListener('input', function () { push(true); });
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-tone]') : null;
      if (!b) return;
      var next = toneOf(b.getAttribute('data-tone'));
      if (next === tone) return;
      tone = next;
      push(true);
    });

    (window.MHCFG ? MHCFG.get() : api('/api/config', { cache: 'no-store' }))
      .then(function (r) {
        var c = (r && r.config) || {};
        tone = toneOf(c.pdBarTone);
        a.value = Math.round(clampNum(c.pdBarAlpha, 0, 1, GLASS_DEF.a / 100) * 100);
        push(false);
      })
      .catch(function (e) {
        if (window.console && console.warn) console.warn('[player-settings] load pdBar failed:', e);
        paint();
      });
  })();

  /* ------------------------------------------------------ 三、片尾连播卡
     关掉后播放器保持现有「ended 自动下一集」，不再浮连播卡。
     和栏外观同一套写法：谁改谁写盘，播放器那边只跟随事件。 */
  (function nextCard() {
    var sw = document.getElementById('pdNextCard');
    if (!sw) return;
    function push(save) {
      document.dispatchEvent(new CustomEvent('mh-pd-nextcard', { detail: { on: !!sw.checked } }));
      if (!save) return;
      post('/api/config', { pdNextCard: !!sw.checked }).catch(function (e) {
        if (window.toast) toast('保存连播卡设置失败：' + ((e && e.message) || e));
      });
    }
    sw.addEventListener('change', function () { push(true); });
    (window.MHCFG ? MHCFG.get() : api('/api/config', { cache: 'no-store' }))
      .then(function (r) {
        var c = (r && r.config) || {};
        sw.checked = c.pdNextCard !== false;
        push(false);
      })
      .catch(function (e) {
        if (window.console && console.warn) console.warn('[player-settings] load pdNextCard failed:', e);
        sw.checked = true;
      });
  })();

  /* ------------------------------------------------------ 四、切标签小窗
     默认开；播放器切标签时自动缩成 320×180 画中画。小窗上的开关图标与小窗/设置页共用
     pdMini 配置和 mh-pd-mini 事件，谁改谁写盘，另一边只跟随。 */
  (function mini() {
    var sw = document.getElementById('pdMiniSw');
    if (!sw) return;
    function push(save) {
      document.dispatchEvent(new CustomEvent('mh-pd-mini', { detail: { on: !!sw.checked } }));
      if (!save) return;
      post('/api/config', { pdMini: !!sw.checked }).catch(function (e) {
        if (window.toast) toast('保存小窗设置失败：' + ((e && e.message) || e));
      });
    }
    sw.addEventListener('change', function () { push(true); });
    document.addEventListener('mh-pd-mini', function (ev) {
      var on = !(ev && ev.detail && ev.detail.on === false);
      if (sw.checked !== on) sw.checked = on;
    });
    (window.MHCFG ? MHCFG.get() : api('/api/config', { cache: 'no-store' }))
      .then(function (r) {
        var c = (r && r.config) || {};
        sw.checked = c.pdMini !== false;
        push(false);
      })
      .catch(function (e) {
        if (window.console && console.warn) console.warn('[player-settings] load pdMini failed:', e);
        sw.checked = true;
      });
  })();

  /* ------------------------------------------------------ 五、停靠时左页默认收起
     默认开（收起）；播放器首次打开停靠时按它决定是否加 pd-peek。
     只读写 config，下次打开播放器生效。 */
  (function peekDefault() {
    var sw = document.getElementById('pdPeekSw');
    if (!sw) return;
    var touched = false;
    function emit(on) {
      try {
        if (document.dispatchEvent && typeof CustomEvent === 'function') {
          document.dispatchEvent(new CustomEvent('mh-pd-peek', { detail: { on: on } }));
        }
      } catch (e) { }
    }
    function push(save) {
      var on = !!sw.checked;
      emit(on);
      if (!save) return;
      post('/api/config', { pdPeekDefault: on }).catch(function (e) {
        if (window.toast) toast('保存左页默认态设置失败：' + ((e && e.message) || e));
      });
    }
    sw.addEventListener('change', function () { touched = true; push(true); });
    document.addEventListener('mh-pd-peek', function (ev) {
      var on = !(ev && ev.detail && ev.detail.on === false);
      touched = true;
      if (sw.checked !== on) sw.checked = on;
    });
    (window.MHCFG ? MHCFG.get() : api('/api/config', { cache: 'no-store' }))
      .then(function (r) {
        if (touched) return;
        var c = (r && r.config) || {};
        sw.checked = c.pdPeekDefault !== false;
      })
      .catch(function (e) {
        if (window.console && console.warn) console.warn('[player-settings] load pdPeekDefault failed:', e);
        if (!touched) sw.checked = true;
      });
  })();

  /* -------------------------------------------------------- 二、动画画质 */
  (function enhance() {
    if (window.MHWEB) return;
    var frameSw = document.getElementById('advFrame');
    var superSw = document.getElementById('advSuper');
    var backendSel = document.getElementById('advRifeBackend');
    var note = document.getElementById('advNote');
    if (!frameSw || !superSw) return;

    var cfg = {
      frameMode: 'off', superRes: false, tier: 'm', rifeReady: false,
      rifeBackend: 'auto', rifeBackendActual: 'ncnn'
    };
    var BACKEND_LABEL = { ov: 'OpenVINO', ncnn: 'Vulkan', rs: 'Rust' };
    var gpuVendor = 0;
    var installed = [];

    /* 下拉只列这台机器真正能用的后端：N/A 不再看到「Intel 加速」，
       rs 装了才出现；当前配置指向不可用后端时保留一项并标「未安装」，
       不把用户的配置悄悄改掉。 */
    function paintBackends() {
      if (!backendSel) return;
      var rows = [
        ['auto', gpuVendor === 0x8086
          ? '自动（Intel 优先 OpenVINO，其它 Vulkan）'
          : '自动（Vulkan）'],
        ['ncnn', '通用（Vulkan / CPU）']
      ];
      if (gpuVendor === 0x8086 && installed.indexOf('ov') >= 0) {
        rows.push(['ov', 'Intel 加速（OpenVINO）']);
      }
      if (installed.indexOf('rs') >= 0) {
        rows.push(['rs', 'Rust（i 卡轻量包）']);
      }
      var cur = String(cfg.rifeBackend || 'auto');
      var has = rows.some(function (x) { return x[0] === cur; });
      if (!has) rows.push([cur, (BACKEND_LABEL[cur] || cur) + '（未安装）']);
      backendSel.innerHTML = '';
      rows.forEach(function (x) {
        var o = document.createElement('option');
        o.value = x[0];
        o.textContent = x[1];
        if (x[0] === cur) o.selected = true;
        if (x[0] === cur && !has) o.disabled = true;
        backendSel.appendChild(o);
      });
    }

    function paint() {
      frameSw.checked = cfg.frameMode !== 'off';
      superSw.checked = !!cfg.superRes;
      paintBackends();
      if (!note) return;
      var actual = BACKEND_LABEL[cfg.rifeBackendActual] || 'Vulkan';
      note.textContent = '当前：' + (cfg.frameMode === 'off'
        ? '不插帧'
        : (cfg.frameMode === 'cpu'
          ? 'CPU 插帧（块匹配 mvtools，不吃显卡，建议 720p）'
          : 'GPU 插帧（RIFE · ' + actual + '）'))
        + ' · ' + (cfg.superRes
          ? 'Anime4K ' + String(cfg.tier || 'm').toUpperCase()
            + (String(cfg.tier || '').toLowerCase() === 'ul'
              ? '（' + (window.MHUL ? MHUL.short(gpuVendor) : 'UL 最吃 GPU') + '）'
              : '')
          : '不超分')
        + (cfg.rifeReady ? '' : '（插帧引擎未安装，勾选后要先去「维护 · 缓存 → 动画播放与 BT」下载插帧包）')
        + '。超分细档在播放器「增强」里改，两边同步。';
    }

    function pdEnhancePayload(cfg) {
      return { mode: cfg.frameMode, super: cfg.superRes, tier: cfg.tier, rifeBackend: cfg.rifeBackend };
    }
    function pdTogglePayload(cfg) {
      return { frameMode: cfg.frameMode, superRes: cfg.superRes, tier: cfg.tier, rifeBackend: cfg.rifeBackend };
    }

    function write(then) {
      if (window.MHPLAYER && window.MHPLAYER.isOpen && window.MHPLAYER.isOpen()) {
        var enhanceApi = window.manganest && window.manganest.api;
        if (!enhanceApi || typeof enhanceApi.mh_player_enhance !== 'function') {
          if (then) then();
          return;
        }
        try {
          enhanceApi.mh_player_enhance(pdEnhancePayload(cfg)).then(function () {
            if (then) then();
          }).catch(function (e) {
            if (window.console && console.warn) console.warn('[player-settings] enhance failed:', e);
            if (window.toast) toast('切换动画画质失败：' + ((e && e.message) || e), 4500);
            if (then) then();
          });
        } catch (e) {
          if (window.console && console.warn) console.warn('[player-settings] enhance failed:', e);
          if (window.toast) toast('切换动画画质失败：' + ((e && e.message) || e), 4500);
          if (then) then();
        }
      } else {
        post('/api/anime/plugins/toggle', pdTogglePayload(cfg))
          .then(function () { if (then) then(); })
          .catch(function (e) {
            if (window.toast) toast('切换动画画质失败：' + ((e && e.message) || e), 4500);
            if (then) then();
          });
      }
    }

    frameSw.onchange = function () {
      /* 这里是「开/关」开关，不是档位选择：开着就保持用户原来的非 off 档
         （CPU / GPU 在播放器「增强」抽屉里切），只有从关切到开时才默认 GPU。 */
      if (!frameSw.checked) cfg.frameMode = 'off';
      else if (cfg.frameMode === 'off') cfg.frameMode = 'rife';
      paint();
      write();
    };

    if (backendSel) backendSel.onchange = function () {
      cfg.rifeBackend = String(backendSel.value || 'auto');
      paint();
      write();
    };

    superSw.onchange = function () {
      cfg.superRes = superSw.checked;
      paint();
      var go = function () {
        write();
      };
      if (!cfg.superRes) { go(); return; }
      /* 第一次开超分：先把该档 shader 装上，装不上就别把开关点亮 */
      post('/api/anime/plugins/superres/install', { tier: cfg.tier })
        .then(function (r) {
          if (r && r.ok === false) throw new Error(r.error || 'Anime4K 装不上');
          go();
        }).catch(function (e) {
          cfg.superRes = false;
          paint();
          if (window.toast) toast('超分打不开：' + ((e && e.message) || e), 5000);
        });
    };

    function load() {
      return api('/api/anime/plugins', { cache: 'no-store' })
        .then(function (p) {
          cfg.frameMode = String((p && p.frameMode) || 'off');
          cfg.superRes = !!(p && p.superRes);
          cfg.tier = String((p && p.tier) || 'm');
          cfg.rifeReady = !!(p && p.rifeReady);
          cfg.rifeBackend = String((p && p.rifeBackendChoice) || 'auto');
          cfg.rifeBackendActual = String((p && p.rifeBackend) || 'ncnn');
          gpuVendor = Number((p && p.gpuVendor) || 0);
          installed = ((p && p.rifeBackends) || []).slice();
          paint();
        }).catch(function (e) {
          if (window.console && console.warn) console.warn('[player-settings] load plugins failed:', e);
          paint();
        });
    }

    load();
    /* 从播放器「增强」里改完回到这个页签时，把开关对齐（同一份 config）。 */
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) load();
    });
  })();
})();
