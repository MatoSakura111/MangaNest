/* 播放器壳 · 在线源 UI
   只管：源 chip、侧栏源列表、pending 选中、失败回调。
   不管：播放器布局/全屏、视频窗、控件、菜单其他分组。 */

window.MHPD_ONSRC = function (deps) {
  'use strict';

  var S = deps.S, $ = deps.$;
  var sec = deps.sec, card = deps.card, checkSvg = deps.checkSvg || '', smoothText = deps.smoothText;
  var closeMenu = deps.closeMenu, renderMenu = deps.renderMenu;

  /** 在线源侧栏：没有在线上下文（本地播放）时整组不出现。 */
  function renderSrc(parent) {
    var ctx = S.onsrc;
    if (!ctx || !(ctx.sources || []).length) return;
    var list = ctx.sources || [];
    var d = card ? card(parent, '切换播放源', list.length + ' 站') : sec(parent, '在线源');
    var target = S.srcPending || ctx.source;
    list.forEach(function (s) {
      var isOn = String(s.id) === String(target);
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'pdopt pdsrcopt' + (isOn ? ' on' : '');
      if (S.srcPending) {
        b.disabled = true;
        b.classList.add('busy');
      }
      var ic = document.createElement('img');
      ic.className = 'pdsrcico';
      ic.alt = '';
      ic.src = s.icon || '';
      ic.onerror = function () { ic.style.visibility = 'hidden'; };
      var main = document.createElement('span');
      main.className = 'pdopt-m';
      var t = document.createElement('span');
      t.className = 'pdopt-l';
      t.textContent = (s.label || s.id) + (S.srcPending && String(s.id) === String(S.srcPending) ? ' · 切换中' : '');
      main.appendChild(t);
      b.appendChild(ic);
      b.appendChild(main);
      if (isOn && checkSvg) {
        var ck = document.createElement('span');
        ck.className = 'pdchk';
        ck.innerHTML = checkSvg;
        b.appendChild(ck);
      } else {
        var ph = document.createElement('span');
        ph.className = 'pdchk pdchk-ph';
        ph.setAttribute('aria-hidden', 'true');
        ph.innerHTML = checkSvg;
        b.appendChild(ph);
      }
      b.onclick = function () {
        if (S.srcPending || typeof ctx.pick !== 'function') return;
        var p = null;
        try { p = ctx.pick(s.id); } catch (e) { }
        if (p && typeof p.then === 'function') {
          p.then(function () { closeMenu(); }, function () { closeMenu(); });
        } else {
          closeMenu();
        }
      };
      d.appendChild(b);
    });
  }

  /** 顶栏那颗源 chip：没有在线上下文时隐藏；pending 时显示目标源 + 切换中。 */
  function paintSrcChip() {
    var chip = $('pdSrc');
    var ctx = S.onsrc;
    if (!ctx || !(ctx.sources || []).length) {
      if (chip) {
        chip.style.display = 'none';
        chip.classList.remove('busy');
      }
      if ($('pdSrcLabel')) smoothText($('pdSrcLabel'), '源');
      return;
    }
    if (chip) {
      chip.style.display = '';
      chip.classList.toggle('busy', !!S.srcPending);
    }
    var target = S.srcPending || ctx.source;
    var cur = null;
    (ctx.sources || []).forEach(function (s) {
      if (String(s.id) === String(target)) cur = s;
    });
    if ($('pdSrcLabel')) {
      smoothText($('pdSrcLabel'), ((cur && cur.label) || '源') + (S.srcPending ? ' · 切换中' : ''));
    }
    if ($('pdSrcIco')) {
      var ico = (cur && cur.icon) || '';
      if (ico) {
        if ($('pdSrcIco').getAttribute('src') !== ico) $('pdSrcIco').src = ico;
        $('pdSrcIco').style.visibility = 'visible';
      } else {
        $('pdSrcIco').style.visibility = 'hidden';
      }
    }
  }

  function setOnsrc(ctx) {
    var prev = S.onsrc || null;
    var changed = !ctx || !prev || String(prev.title || '') !== String(ctx.title || '')
      || String(prev.ep || '') !== String(ctx.ep || '');
    S.onsrc = ctx || null;
    /* PL-02：换在线源上下文即换媒体 → mediaGen 递增，旧代次的 state/上报全部作废。 */
    if (changed) S.mediaGen = (Number(S.mediaGen) || 0) + 1;
    if (!ctx) {
      S.onFail = null;
      S.lastErr = '';
      S.srcPending = '';
      if (S.menu === 'src') closeMenu();
    }
    paintSrcChip();
    if (S.menu === 'src') { S.menuSig = ''; renderMenu(); }
  }

  function setSrcPending(id) {
    S.srcPending = id ? String(id) : '';
    paintSrcChip();
    if (S.menu === 'src') { S.menuSig = ''; renderMenu(); }
  }

  function watchFail(fn) { S.onFail = typeof fn === 'function' ? fn : null; }
  function clearFail() { S.onFail = null; S.lastErr = ''; }

  return {
    renderSrc: renderSrc,
    paintSrcChip: paintSrcChip,
    setOnsrc: setOnsrc,
    setSrcPending: setSrcPending,
    watchFail: watchFail,
    clearFail: clearFail
  };
};