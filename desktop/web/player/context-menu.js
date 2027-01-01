/** 播放器自绘右键菜单（从 player-dock.js 拆分）。 */
window.MHPD_CTX = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON;

  function ico(name, fallback, size) {
    var gi = window.ICON;
    if (gi && typeof gi.has === 'function' && gi.has(name) && typeof gi.svg === 'function') return gi.svg(name, size || 16);
    return fallback || '';
  }

  function ico(name, fallback, size) {
    var gi = window.ICON;
    if (gi && typeof gi.has === 'function' && gi.has(name) && typeof gi.svg === 'function') return gi.svg(name, size || 16);
    return fallback || '';
  }

  /* ---------------------------------------------------------------- 右键菜单
     自绘。三条硬约束，动之前先看清楚：

       1. **原生视频窗是 WS_POPUP 子窗，永远盖在网页上面**。
          菜单要能看见，必须先 `mh_player_video(false)` 把视频藏掉 ——
          用户已拍板"右键瞬间允许视频黑一下"。
       2. **放回失败 = 永久黑屏**。选中 / 点外面 / Esc / 播放器关闭，
          每一条关闭路径都要放回，`ctxClose()` 里再兜一次。
       3. 上一版是调宿主弹原生菜单（TrackPopupMenuEx），主线程在那上面阻塞，
          mpv 的唤醒线程跟着饿死 —— 界面看到的就是
          「右键看详细设置居然会导致暂停」。现在菜单是纯 DOM，不碰宿主线程。

     另外删掉了「定位文件 / 复制链接」：用不上，
     第四项换成「画面比例」，比那个有用得多。 */
  var CTX = { el: null };

  function ctxEl(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function ctxClose() {
    document.removeEventListener('pointerdown', ctxOutside, true);
    if (CTX.el) {
      if (CTX.el.parentNode) CTX.el.parentNode.removeChild(CTX.el);
      CTX.el = null;
    }

    /* 菜单期间不允许收栏（barsCanHide 里也看了 CTX.el）。
       ⚠ 收完**不许** C.showBars()：右键开菜单时栏可能正收着，明确要求
       「右键操作通通不允许调用出上下栏」。只把原本露着的栏重新计时。 */
    if (S.open && S.bars) C.scheduleHide();
  }

  function ctxOutside(e) {
    if (!CTX.el || CTX.el.contains(e.target)) return;
    /* 这一下只负责收菜单 —— 紧跟着的 click 不许再当成「点画面暂停/播放」。
       和抽屉那条路同一个口径（S.clickMute），但分开记：菜单关掉后 400ms 内
       点画面（含双击的第一下）一律只收菜单。 第 1 条。 */
    S.ctxMute = Date.now();
    ctxClose();
  }

  function ctxItem(label, hint, onPick, isOn) {
    var b = ctxEl('div', 'pdctx-i' + (isOn ? ' on' : ''));
    b.setAttribute('role', 'menuitem');
    b.setAttribute('tabindex', '-1');
    if (isOn) b.setAttribute('aria-checked', 'true');
    b.appendChild(ctxEl('span', '', label));
    if (hint) b.appendChild(ctxEl('span', 'k', hint));
    if (isOn) {
      var ck = ctxEl('span', 'pdchk');
      ck.innerHTML = ico('check', ICON.check, 14);
      b.appendChild(ck);
    }
    if (onPick) {
      b.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        ctxClose();
        onPick();
      };
    }
    return b;
  }

  function ctxClampSub(w) {
    if (!w || !w.querySelector) return;
    var m = w.querySelector('.pdctx-subm');
    if (!m || !m.getBoundingClientRect) return;
    if (m.style) m.style.top = '0px';
    var r = m.getBoundingClientRect();
    if (!r || !r.height) return;
    var shift = 0;
    if (r.bottom > window.innerHeight - 8) shift -= r.bottom - (window.innerHeight - 8);
    if (r.top + shift < 8) shift += 8 - (r.top + shift);
    if (m.style) m.style.top = Math.round(shift) + 'px';
  }

  function ctxSub(label, items) {
    var w = ctxEl('div', 'pdctx-sub');
    var trig = ctxItem(label, '', null);
    trig.setAttribute('aria-haspopup', 'true');
    trig.setAttribute('aria-expanded', 'false');
    w.appendChild(trig);
    var m = ctxEl('div', 'pdctx-subm');
    m.setAttribute('role', 'menu');
    items.forEach(function (it) { m.appendChild(it); });
    w.appendChild(m);
    w.addEventListener('pointerenter', function () {
      setTimeout(function () { if (CTX.el && CTX.el.contains(w)) ctxClampSub(w); }, 0);
    });
    return w;
  }

  function ctxItemVisible(it) {
    var p = it && it.parentNode;
    if (p && p.classList && p.classList.contains('pdctx-subm')) {
      var sub = p.parentNode;
      return !!(sub && sub.classList && sub.classList.contains('open'));
    }
    return true;
  }

  function ctxFlat() {
    if (!CTX.el || !CTX.el.querySelectorAll) return [];
    return Array.prototype.slice.call(CTX.el.querySelectorAll('.pdctx-i')).filter(ctxItemVisible);
  }

  function ctxSubOf(it) {
    var p = it && it.parentNode;
    return (p && p.classList && p.classList.contains('pdctx-sub')) ? p : null;
  }

  function ctxCloseSub(sub) {
    if (!sub) return;
    sub.classList.remove('open');
    var tr = sub.querySelector && sub.querySelector('.pdctx-i');
    if (tr && tr.setAttribute) tr.setAttribute('aria-expanded', 'false');
  }

  function ctxOpenSub(sub) {
    if (!sub) return;
    sub.classList.add('open');
    var tr = sub.querySelector && sub.querySelector('.pdctx-i');
    if (tr && tr.setAttribute) tr.setAttribute('aria-expanded', 'true');
    ctxClampSub(sub);
  }

  function ctxFocusFirst(root, sel) {
    if (!root || !root.querySelector) return false;
    var el = root.querySelector(sel || '.pdctx-i');
    if (el && typeof el.focus === 'function') { el.focus(); return true; }
    return false;
  }

  /** 右键菜单键盘：方向键导航 / 左右展开收起子菜单 / Enter 激活。Esc 仍走 MHESC 统一栈。 */
  function ctxKey(e) {
    if (!CTX.el || !e) return false;
    var k = e.key;
    var items = ctxFlat();
    if (!items.length) return false;
    var cur = document.activeElement;
    if (!cur || !CTX.el.contains(cur)) cur = null;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      var idx = cur ? items.indexOf(cur) : -1;
      var dir = k === 'ArrowDown' ? 1 : -1;
      var next = items[(idx + dir + items.length) % items.length];
      if (idx < 0) next = items[dir > 0 ? 0 : items.length - 1];
      if (next && typeof next.focus === 'function') next.focus();
      return true;
    }
    if (k === 'ArrowRight') {
      var subR = ctxSubOf(cur);
      if (!subR) return false;
      ctxOpenSub(subR);
      var kids = subR.querySelectorAll ? subR.querySelectorAll('.pdctx-subm .pdctx-i') : [];
      if (kids && kids[0] && typeof kids[0].focus === 'function') kids[0].focus();
      return true;
    }
    if (k === 'ArrowLeft') {
      var p = cur && cur.parentNode;
      var subL = (p && p.classList && p.classList.contains('pdctx-subm')) ? p.parentNode : ctxSubOf(cur);
      if (!subL) return false;
      var trg = subL.querySelector && subL.querySelector('.pdctx-i');
      ctxCloseSub(subL);
      if (trg && typeof trg.focus === 'function') trg.focus();
      return true;
    }
    if (k === 'Enter') {
      if (!cur) return false;
      var subE = ctxSubOf(cur);
      if (subE) {
        ctxOpenSub(subE);
        var kidsE = subE.querySelectorAll ? subE.querySelectorAll('.pdctx-subm .pdctx-i') : [];
        if (kidsE && kidsE[0] && typeof kidsE[0].focus === 'function') kidsE[0].focus();
        return true;
      }
      if (typeof cur.onclick === 'function') { cur.onclick({ stopPropagation: function () {} }); return true; }
      return false;
    }
    return false;
  }

  /** 右键菜单。参数是 DOM contextmenu 事件给的视口 CSS 坐标。
   *
   *  B1 之前视频窗是顶层窗，菜单要能看见必须先把视频藏掉（已定
   *  "允许黑一下"）；现在视频在 WebView2 下面，菜单直接浮在画面上，
   *  画面继续播。 */
  function contextMenu(x, y) {
    if (!S.open) return;
    ctxClose();
    C.clickDrop();
    var el = ctxEl('div', 'pdctx');
    var st = S.st || {};
    /* 底色三档的变量挂在 [data-bar-tone] 选择器上；菜单是 body 的直接子节点，
       不把当前档复制过来就永远用「跟随主题」那一套 —— 
       「底色更改你漏了右键菜单」。 */
    if (S.root) {
      var btone = S.root.getAttribute('data-bar-tone');
      if (btone) el.setAttribute('data-bar-tone', btone);
    }

    el.appendChild(ctxItem('媒体信息', '', function () { C.openMenu('info'); }));
    el.appendChild(ctxItem('跳过片头 (+85s)', 'S', function () { C.manualSkip(); }));
    var ex = window.MHPlayerExtras;
    var seriesKey = (C.currentSeriesKey && C.currentSeriesKey()) || '';
    var autoOn = !!(ex && seriesKey && ex.autoSkipEnabled(ex.getSeriesPref(seriesKey)));
    el.appendChild(ctxItem('自动跳过片头/片尾', '按番记忆', function () {
      if (!ex || !seriesKey) { C.say('当前剧集无法记忆自动跳过', 2400); return; }
      var next = !ex.autoSkipEnabled(ex.getSeriesPref(seriesKey));
      ex.setAutoSkipPref(seriesKey, next);
      if (typeof C.resetAutoSkip === 'function') C.resetAutoSkip();
      C.say(next ? '已开启自动跳过片头/片尾（按番记忆）' : '已关闭自动跳过片头/片尾', 2400);
    }, autoOn));
    var chaps = Array.isArray(st.chapters) ? st.chapters : [];
    if (chaps.length > 1) {
      el.appendChild(ctxSub('章节跳转', chaps.map(function (c, ci) {
        var ct = Number(c.time) || 0;
        var label = (c.title && String(c.title).trim()) || ('章节 ' + (ci + 1));
        return ctxItem(label, C.fmt(ct), function () {
          C.optimisticSeek(ct);
          C.osd(ICON.ff, label);
          C.sendCmd('seek', ct, { sync: true });
        });
      })));
    }

    var curSpeed = Number(st.speed) || 1;
    el.appendChild(ctxSub('播放速度', C.MENU_SPEEDS.map(function (sp) {
      return ctxItem(sp + '×', '', function () {
        C.sendCmd('speed', sp, {
          sync: true,
          onOk: function () {
            if (S.st) S.st.speed = sp;
            C.say('播放速度 ' + sp + '×', 2200);
          }
        });
      }, Math.abs(curSpeed - sp) < 0.01);
    })));

    /* 画面比例：mpv 的 `video-aspect-override`。
       "填满" = -1（拉伸，不看原始比例）、"原始" = no（清掉覆盖）。 */
    var curAspect = String(st.aspect || 'no');
    el.appendChild(ctxSub('画面比例', [
      ['16:9', '16:9'], ['4:3', '4:3'], ['填满', '-1'], ['原始', 'no']
    ].map(function (a) {
      return ctxItem(a[0], '', function () {
        C.host('mh_player_cmd', 'aspect', a[1]).then(function () {
          C.say('画面比例 ' + a[0], 2000);
        }).catch(function (e) { C.say('改不了：' + ((e && e.message) || e), 4000); });
      }, curAspect === a[1]);
    })));

    el.appendChild(ctxEl('div', 'pdctx-sep'));
    el.appendChild(ctxItem('快捷键', '?', function () {
      if (window.MHSHORTCUTS) MHSHORTCUTS.open();
    }));
    el.appendChild(ctxItem('截图存到图片目录', '', function () {
      C.host('mh_player_shot').then(function (r) {
        C.say(r && r.path ? '已截图：' + r.path : '已截图', 4000);
      }).catch(function (e) { C.say('截图失败：' + ((e && e.message) || e), 5000); });
    }));

    document.body.appendChild(el);

    /* 先量再摆，别让菜单飘出窗口（右下角右键最容易撞边） */
    var r = el.getBoundingClientRect();
    var left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8));
    var top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    /* 贴着右边界时子菜单往左翻，否则展开就跑到窗口外 */
    if (left + r.width + 112 > window.innerWidth) el.classList.add('flip');
    /* 菜单缩放从锚点 / 光标位置长出（限幅在菜单矩形内）。 */
    var ox = Math.max(0, Math.min(r.width, x - left));
    var oy = Math.max(0, Math.min(r.height, y - top));
    el.style.transformOrigin = ox.toFixed(1) + 'px ' + oy.toFixed(1) + 'px';

    CTX.el = el;
    ctxFocusFirst(el);
    /* 右键只开菜单，**不要**顺手把上下栏叫出来：菜单是浮层，栏收着也照样能点，
       栏由光标贴上/下边单独唤出。 */
    setTimeout(function () {
      document.addEventListener('pointerdown', ctxOutside, true);
    }, 0);
  }

  /** Esc 分层：播放器按"最上层先收"的顺序退一层。
   *  右键菜单 → 抽屉 → 全屏 → 关播放器。**关播放器不会关底下的详情页**，
   *  下一次 Esc 才轮到详情页（那一层在 anime.js 的 ESCSTACK 里）。
   *
   *  入口只有一个：anime.js 那个唯一的 window 捕获监听调 `MHPLAYER.escape()`
   *  （本模块不再自己监听 Esc）。`escAt` 仍然留着 —— 长按 Esc 的系统重复事件
   *  会连着进来，没有闸门就会一口气退到底、把视频关掉。 */

  function ctxOpen() { return !!CTX.el; }
  return { contextMenu: contextMenu, ctxClose: ctxClose, ctxOpen: ctxOpen, ctxKey: ctxKey, ctxClampSub: ctxClampSub };
};
