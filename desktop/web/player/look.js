/** 播放器栏外观（不透明度 / 底色）与右侧抽屉宽度拖拽（从 player-dock.js 拆分）。 */
window.MHPD_LOOK = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  /* ------------------------------------------------------- 栏外观（栏的底色）
     2026-11-25 第三版：
       · 「我明确要求了没有上下栏背景，都要保证其中的字与 UI 的可读性」——
         滑块范围 0–100%，0 = 栏底整层不画（CSS 的 .bar-void，连边框投影一起摘）。
         可读性改由画面上下缘的**渐变遮罩**负责（.pdstage::before/::after），
         所以下限那条规则（--pd-bar-floor）整条删掉了。
       · 「个性化压根没跟随」—— 根因是栏底 alpha 以前要经过
         `max(calc(基准 × 滑块), 下限)` 两层嵌套函数，一层不解析整条
         background 就失效。现在 JS 把滑块值**直接**写进 --pd-bar-fill，
         CSS 只拿它当 alpha，中间没有任何加工。
       · 毛玻璃滑块删了：栏下面是原生视频窗，网页层采样不到它的像素。

     两个数：不透明度（0–1）+ 底色（auto / dark / light）。
     存在 config 的 `pdBarAlpha` / `pdBarTone`；外观页「播放器」卡读写同一份，
     任意一边改完派 `mh-pd-glass`，另一边立刻跟上。

     第四版（同一天第 3 条）：这块从顶栏小浮层搬进增强侧边栏的**底部**，
     控件在 renderLook 里跟着抽屉一起重建。 */
  /* 2026-12-01 用户：「悬浮条默认不透明度为 0%」—— 默认值从 0.72 改成 0。
     栏底 0 = 一层都不画，字全靠画面上下缘的渐变遮罩（--pd-scrim-a 自动顶到 1）。
     用户机器上早就存着 pdBarAlpha:0，这条改的是**新装/没写过这个键**的口径，
     以及设置页滑块第一次打开时停的位置（见 player-settings.js 的 GLASS_DEF）。 */
  var GLASS_DEF = { a: 0, tone: 'auto' };
  /* 外观页的改动同步过来：只 Update 内存 + 重画，不写盘（盘由发起方写）。
     挂一次就够，所以放在 bind() 里的 GLASS_SYNC 闸门后面。 */
  var GLASS_SYNC = false;

  function glassNum(v, def, lo, hi) {
    var n = Number(v);
    if (!isFinite(n)) n = def;
    return Math.min(hi, Math.max(lo, n));
  }

  function glassTone(v) {
    v = String(v || '').toLowerCase();
    return (v === 'dark' || v === 'light') ? v : 'auto';
  }

  /* 2026-11-25 第三版：按档位夹下限那套整条删掉了 —— 约定
     「没有上下栏背景」，可读性改由画面上下缘的渐变遮罩负责。别再按档位夹 value。 */

  function glassApply() {
    var g = S.glass || GLASS_DEF;
    var a = glassNum(g.a, GLASS_DEF.a, 0, 1);
    g.a = a;
    if (S.root) {
      /* 唯一落点：0–1 直接映射 --pd-bar-fill，遮罩强度线性互补 (1 - a)。 */
      S.root.style.setProperty('--pd-bar-fill', String(a));
      S.root.style.setProperty('--pd-scrim-a', String(Math.max(0, 1 - a).toFixed(3)));
      /* 低不透明度时切到浅色前景，保证渐变遮罩上的文字与控件可读性；不影响侧边抽屉。 */
      S.root.classList.toggle('bar-bare', a <= 0.45);
      /* data-bar-tone 只写具体档；auto 就摘掉属性，颜色完全跟随预设 */
      if (g.tone === 'dark' || g.tone === 'light') S.root.setAttribute('data-bar-tone', g.tone);
      else S.root.removeAttribute('data-bar-tone');
    }
    var aEl = $('pdGa');
    if (aEl) {
      aEl.value = String(Math.round(a * 100));
      if ($('pdGaV')) $('pdGaV').textContent = Math.round(a * 100) + '%';
      C.fill(aEl);
    }
    var box = $('pdTone');
    if (box) {
      box.querySelectorAll('[data-tone]').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-tone') === g.tone);
      });
    }
  }

  /* 栏外观的落盘：拖滑块 240ms 一次（config 是整份原子写，不能每格都写）。 */
  var lookSaveT = 0;
  function glassSave() {
    var g = S.glass || GLASS_DEF;
    C.postJSON('/api/config', { pdBarAlpha: g.a, pdBarTone: g.tone }).catch(function () { });
    document.dispatchEvent(new CustomEvent('mh-pd-glass', { detail: { a: g.a, tone: g.tone } }));
  }

  function glassLater() {
    glassApply();
    clearTimeout(lookSaveT);
    lookSaveT = setTimeout(glassSave, 240);
  }

  /** 侧边栏底部那块「栏外观」（第 3 条）。
   *
   *  从顶栏小浮层搬进增强侧边栏：**没有**任何分隔线，直接接在 Anime4K 后面。
   *  控件是每次 renderEnh 重建的，所以监听也在这里挂（挂到旧节点上等于没挂）。
   *  外观页的「播放器」卡读写同一份 config，改完派 mh-pd-glass，两边同步。 */
  function renderLook(box) {
    var c = C.card(box, '控制栏外观');
    C.sliderRow(c, '不透明度', Math.round(((S.glass && S.glass.a) || 0) * 100), 0, 100, 1,
      function (v) { return v + '%'; },
      function (v) {
        S.glass.a = glassNum(v, 72, 0, 100) / 100;
        glassLater();
      },
      { id: 'pdGa', valId: 'pdGaV', aria: '栏不透明度' });

    var sub = document.createElement('div');
    sub.className = 'pdsub-t';
    sub.textContent = '底色';
    c.appendChild(sub);

    var modes = document.createElement('div');
    modes.className = 'pdg-modes';
    modes.id = 'pdTone';
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', '栏底色');
    [['auto', '跟随主题'], ['dark', '深色'], ['light', '浅色']].forEach(function (o) {
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('data-tone', o[0]);
      b.textContent = o[1];
      modes.appendChild(b);
    });
    c.appendChild(modes);
    modes.addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-tone]') : null;
      if (!b) return;
      ev.stopPropagation();
      var tone = glassTone(b.getAttribute('data-tone'));
      if (tone === S.glass.tone) return;
      S.glass.tone = tone;
      glassLater();
    });

    /* 刚建出来的控件要立刻显示当前值（不然是一片默认态） */
    glassApply();
  }

  /** 读一次 config 就套上；读不到就用默认（0% / 跟随主题），绝不卡住播放。 */
  function glassLoad() {
    S.glass = { a: GLASS_DEF.a, tone: GLASS_DEF.tone };
    glassApply();
    (window.MHCFG ? MHCFG.get() : C.getJSON('/api/config')).then(function (r) {
      var c = (r && r.config) || {};
      S.glass = {
        a: glassNum(c.pdBarAlpha, GLASS_DEF.a, 0, 1),
        tone: glassTone(c.pdBarTone)
      };
      glassApply();
    }).catch(function () { });
  }

  /* 播放器右侧抽屉拖拉调宽（248px ~ min(420px, 48% 舞台宽)，双击还原默认，写入 localStorage）。 */
  var PD_MENU_KEY = 'mh_pd_menu_w';
  var PD_MENU_MIN = 248;
  var PD_MENU_MAX = 420;

  function pdMenuMax() {
    var bodyW = S.root ? S.root.getBoundingClientRect().width : (window.innerWidth || 1280);
    return Math.min(PD_MENU_MAX, Math.max(280, Math.round(bodyW * 0.48)));
  }

  function applyPdMenuW(px, persist) {
    if (!S.root) return;
    var n = Math.round(Number(px) || 0);
    var res = $('pdMenuResize');
    if (n > 0) {
      var clamped = Math.max(PD_MENU_MIN, Math.min(pdMenuMax(), n));
      S.root.style.setProperty('--pd-menu', clamped + 'px');
      if (res) {
        res.setAttribute('aria-valuemax', String(pdMenuMax()));
        res.setAttribute('aria-valuenow', String(clamped));
      }
      if (persist) {
        try { localStorage.setItem(PD_MENU_KEY, String(clamped)); } catch (e) { }
      }
    } else {
      S.root.style.removeProperty('--pd-menu');
      if (res) res.removeAttribute('aria-valuenow');
      if (persist) {
        try { localStorage.removeItem(PD_MENU_KEY); } catch (e) { }
      }
    }
  }

  function bindMenuResize() {
    var res = $('pdMenuResize');
    var menu = $('pdMenu');
    if (!res || !menu) return;
    try {
      var saved = Number(localStorage.getItem(PD_MENU_KEY) || 0);
      if (saved >= PD_MENU_MIN) applyPdMenuW(saved, false);
    } catch (e) { }

    var drag = null;
    res.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 || !S.menu) return;
      ev.preventDefault();
      ev.stopPropagation();
      drag = { pid: ev.pointerId, startX: ev.clientX, startW: menu.getBoundingClientRect().width, moved: false };
      res.classList.add('dragging');
      if (S.root) S.root.classList.add('pd-menu-resizing');
      try { res.setPointerCapture(ev.pointerId); } catch (e) { }
    });
    res.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.pid) return;
      var dx = drag.startX - ev.clientX;
      if (!drag.moved && Math.abs(dx) < 2) return;
      drag.moved = true;
      applyPdMenuW(drag.startW + dx, false);
    });
    function finish(ev) {
      if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pid)) return;
      var moved = drag.moved;
      var pid = drag.pid;
      drag = null;
      res.classList.remove('dragging');
      if (S.root) S.root.classList.remove('pd-menu-resizing');
      try { res.releasePointerCapture(pid); } catch (e) { }
      if (moved) {
        var curW = menu.getBoundingClientRect().width;
        if (curW >= PD_MENU_MIN) applyPdMenuW(curW, true);
      }
    }
    res.addEventListener('pointerup', finish);
    res.addEventListener('pointercancel', finish);
    res.addEventListener('lostpointercapture', finish);
    res.addEventListener('dblclick', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      applyPdMenuW(0, true);
    });
    res.addEventListener('keydown', function (ev) {
      if (!S.menu) return;
      var step = ev.shiftKey ? 28 : 12;
      var cur = menu.getBoundingClientRect().width || 288;
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); applyPdMenuW(cur + step, true); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); applyPdMenuW(cur - step, true); }
      else if (ev.key === 'Home') { ev.preventDefault(); applyPdMenuW(PD_MENU_MIN, true); }
      else if (ev.key === 'End') { ev.preventDefault(); applyPdMenuW(pdMenuMax(), true); }
      else if (ev.key === 'Enter' || ev.key === '0') { ev.preventDefault(); applyPdMenuW(0, true); }
    });
  }


  function bindGlassSync() {
    if (GLASS_SYNC) return;
    GLASS_SYNC = true;
    document.addEventListener('mh-pd-glass', function (ev) {
      var d = (ev && ev.detail) || {};
      S.glass = {
        a: glassNum(d.a, GLASS_DEF.a, 0, 1),
        tone: glassTone(d.tone)
      };
      glassApply();
    });
    document.addEventListener('mh-pd-nextcard', function (ev) {
      var d = (ev && ev.detail) || {};
      S.nextCardCfg = d.on !== false;
      if (!S.nextCardCfg && S.nextCard === 'showing') {
        S.nextCard = 'dismissed';
        C.hideNextCard();
      }
    });
  }

  return {
    glassApply: glassApply,
    glassLoad: glassLoad,
    renderLook: renderLook,
    bindMenuResize: bindMenuResize,
    bindGlassSync: bindGlassSync
  };
};
