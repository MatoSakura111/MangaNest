/**
 * MangaNest Web Mobile — 2-Level Appearance (`#tab-look`) Drill-Down,
 * Live 16:9 Preview Cards, and Themed Glass Preset Swatches.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  var LOOK_SUB_META = {
    wall: { title: '壁纸与画面', cardIdx: 0 },
    glass: { title: '玻璃与配色', cardIdx: 1 },
    reader: { title: '阅读器背景', cardIdx: 2 },
    player: { title: '播放器栏外观', cardIdx: 3 },
  };

  function makeNavRow(opts) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-nav-row' + (opts.danger ? ' danger' : '');

    if (opts.icon) {
      var ic = document.createElement('span');
      ic.className = 'mh-nav-ico';
      ic.appendChild(opts.icon);
      btn.appendChild(ic);
    }

    var body = document.createElement('span');
    body.className = 'mh-nav-body';
    var t = document.createElement('b');
    t.textContent = opts.title;
    body.appendChild(t);
    if (opts.sub) {
      var s = document.createElement('i');
      s.textContent = opts.sub;
      body.appendChild(s);
    }
    btn.appendChild(body);

    if (opts.badge) {
      var bd = document.createElement('span');
      bd.className = 'mh-nav-badge' + (opts.badgeAlert ? ' alert' : '');
      bd.textContent = opts.badge;
      btn.appendChild(bd);
    }

    if (!opts.noChevron) {
      var ch = document.createElement('span');
      ch.className = 'mh-nav-chev';
      ch.appendChild(M.icon('chevronRight'));
      btn.appendChild(ch);
    }

    btn.addEventListener('click', opts.onClick);
    return btn;
  }

  function readTextById(id, fallback) {
    var el = document.getElementById(id);
    return (el && el.textContent.trim()) ? el.textContent.trim() : (fallback || '');
  }

  function ensureLookNav() {
    var state = M.state;
    var tabLook = document.getElementById('tab-look');
    if (!tabLook) return null;
    if (state.lookNavEl && state.lookNavEl.isConnected) return state.lookNavEl;
    var nav = document.createElement('div');
    nav.id = 'mhLookNav';
    nav.className = 'mh-nav-stack';
    var grid = tabLook.querySelector('.lookgrid');
    if (grid && grid.parentNode === tabLook) tabLook.insertBefore(nav, grid);
    else tabLook.appendChild(nav);
    state.lookNavEl = nav;
    return nav;
  }

  function recordOrigNode(node) {
    var state = M.state;
    if (!node || !node.parentNode) return;
    for (var i = 0; i < state.lookOrigNodes.length; i += 1) {
      if (state.lookOrigNodes[i].node === node) return;
    }
    state.lookOrigNodes.push({ node: node, parent: node.parentNode, next: node.nextSibling });
  }

  function setMobileLabel(el, nextText) {
    var state = M.state;
    if (!el) return;
    for (var i = 0; i < state.lookOrigTexts.length; i += 1) {
      if (state.lookOrigTexts[i].el === el) {
        el.textContent = nextText;
        return;
      }
    }
    state.lookOrigTexts.push({ el: el, text: el.textContent });
    el.textContent = nextText;
  }

  function createLookPreviewCard(variant) {
    var box = document.createElement('div');
    box.className = 'mh-look-preview';
    box.dataset.variant = variant;
    box.setAttribute('aria-hidden', 'true');

    var bg = document.createElement('div');
    bg.className = 'mh-lp-bg';
    var tint = document.createElement('div');
    tint.className = 'mh-lp-tint';
    var glass = document.createElement('div');
    glass.className = 'mh-lp-glass';

    var ui = document.createElement('div');
    ui.className = 'mh-lp-ui';

    var bar = document.createElement('div');
    bar.className = 'mh-lp-bar';
    var chip = document.createElement('span');
    chip.className = 'mh-lp-chip';
    chip.textContent = variant === 'glass' ? '质感与对比预览' : '壁纸取景预览';
    var meta = document.createElement('span');
    meta.className = 'mh-lp-meta';
    bar.appendChild(chip);
    bar.appendChild(meta);

    var card = document.createElement('div');
    card.className = 'mh-lp-card';
    var thumb = document.createElement('div');
    thumb.className = 'mh-lp-thumb';
    var lines = document.createElement('div');
    lines.className = 'mh-lp-lines';
    var title = document.createElement('b');
    title.textContent = variant === 'glass' ? '玻璃通透与字色可读性' : '画面取景与遮罩层次';
    var desc = document.createElement('span');
    desc.textContent = variant === 'glass' ? '圆角、底色与强调色随下方参数即时变化' : '铺满视口不留边，调节时可实时观察';
    lines.appendChild(title);
    lines.appendChild(desc);
    var cta = document.createElement('span');
    cta.className = 'mh-lp-cta';
    cta.textContent = '继续阅读';
    card.appendChild(thumb);
    card.appendChild(lines);
    card.appendChild(cta);

    ui.appendChild(bar);
    ui.appendChild(card);

    box.appendChild(bg);
    box.appendChild(tint);
    box.appendChild(glass);
    box.appendChild(ui);
    return box;
  }

  function makeLookSection(title, guide, nodes) {
    var sec = document.createElement('div');
    sec.className = 'mh-look-sec';

    if (title || guide) {
      var head = document.createElement('div');
      head.className = 'mh-look-sechead';
      if (title) {
        var b = document.createElement('b');
        b.textContent = title;
        head.appendChild(b);
      }
      if (guide) {
        var p = document.createElement('p');
        p.textContent = guide;
        head.appendChild(p);
      }
      sec.appendChild(head);
    }

    var group = document.createElement('div');
    group.className = 'mh-look-group';
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i]) group.appendChild(nodes[i]);
    }
    sec.appendChild(group);
    return sec;
  }

  function syncLookPreviews() {
    if (!M.isMobileNow()) return;
    var previews = document.querySelectorAll('#tab-look .mh-look-preview');
    if (!previews.length) return;
    var bgLayer = document.getElementById('bgLayer');
    var hasBg = document.body && document.body.classList.contains('has-bg');
    var alphaTxt = readTextById('valCardAlpha', '14%');
    var blurTxt = readTextById('valScrimBlur', '0px');
    var zoomTxt = readTextById('valBgZoom', '铺满');
    var maskTxt = readTextById('valMask', '54%');
    var radTxt = readTextById('valRadius', '16px');

    for (var i = 0; i < previews.length; i += 1) {
      var pv = previews[i];
      var bgEl = pv.querySelector('.mh-lp-bg');
      var metaEl = pv.querySelector('.mh-lp-meta');
      if (bgEl && bgLayer) {
        bgEl.style.backgroundImage = hasBg ? (bgLayer.style.backgroundImage || 'none') : 'none';
        bgEl.style.backgroundPosition = bgLayer.style.backgroundPosition || '50% 50%';
        bgEl.style.transformOrigin = bgLayer.style.transformOrigin || '50% 50%';
        bgEl.style.transform = hasBg ? (bgLayer.style.transform || 'none') : 'none';
      }
      if (metaEl) {
        if (pv.dataset.variant === 'glass') {
          metaEl.textContent = (hasBg ? ('玻璃 ' + alphaTxt) : '纯色模式') + ' · 圆角 ' + radTxt;
        } else {
          metaEl.textContent = hasBg
            ? (zoomTxt + ' · 遮罩 ' + maskTxt + ' · 模糊 ' + blurTxt)
            : '当前为纯色底';
        }
      }
    }
  }

  function enhanceGlassPresetCards() {
    if (!M.isMobileNow()) return;
    var cards = document.querySelectorAll('#glassPresets .glasscard');
    var presets = (typeof root.GLASS_PRESETS !== 'undefined' && Array.isArray(root.GLASS_PRESETS))
      ? root.GLASS_PRESETS : null;
    for (var i = 0; i < cards.length; i += 1) {
      var card = cards[i];
      if (card.dataset.mhPresetSwatched === '1') continue;
      card.dataset.mhPresetSwatched = '1';
      var idx = parseInt(card.dataset.i, 10);
      var def = (presets && isFinite(idx) && presets[idx] && presets[idx].look) ? presets[idx].look : null;
      if (def) {
        card.style.setProperty('--mh-p-bg', def.bg || '');
        card.style.setProperty('--mh-p-ac', def.accent || '');
        card.classList.add('mh-preset-themed');
      }
    }
  }

  function restoreDesktopLookLayout() {
    var state = M.state;
    if (!state.lookEnhanced) return;
    state.lookEnhanced = false;
    for (var i = state.lookOrigNodes.length - 1; i >= 0; i -= 1) {
      var rec = state.lookOrigNodes[i];
      if (rec.parent && rec.node) {
        if (rec.next && rec.next.parentNode === rec.parent) rec.parent.insertBefore(rec.node, rec.next);
        else rec.parent.appendChild(rec.node);
      }
    }
    state.lookOrigNodes = [];
    for (var j = 0; j < state.lookOrigTexts.length; j += 1) {
      var tr = state.lookOrigTexts[j];
      if (tr.el) tr.el.textContent = tr.text;
    }
    state.lookOrigTexts = [];
    var generated = document.querySelectorAll('#tab-look .mh-look-mobile-only');
    for (var k = 0; k < generated.length; k += 1) generated[k].remove();
    var tagged = document.querySelectorAll('#tab-look .mh-swatch-row, #tab-look .mh-switch-row');
    for (var m = 0; m < tagged.length; m += 1) tagged[m].classList.remove('mh-swatch-row', 'mh-switch-row');
  }

  function enhanceMobileLookSubpages() {
    var state = M.state;
    var tabLook = document.getElementById('tab-look');
    if (!tabLook) return;
    if (!M.isMobileNow()) {
      restoreDesktopLookLayout();
      return;
    }
    enhanceGlassPresetCards();
    if (state.lookEnhanced) {
      syncLookPreviews();
      return;
    }
    var cards = tabLook.querySelectorAll('.lookgrid > .lookcard');
    if (cards.length < 4) return;
    state.lookEnhanced = true;

    var sliderRowOf = function (id) {
      var el = document.getElementById(id);
      return el ? el.closest('.slider-row') : null;
    };

    // Card 0: 壁纸与画面
    var wallCard = cards[0];
    var bgActions = wallCard.querySelector(':scope > .actions');
    var bgFileLabel = wallCard.querySelector('label[for="bgFile"]');
    var pickBgColor = document.getElementById('pickBgColor');
    var removeBg = document.getElementById('removeBg');

    var wallWrap = document.createElement('div');
    wallWrap.className = 'mh-look-subwrap mh-look-mobile-only';
    wallWrap.appendChild(createLookPreviewCard('wall'));

    var segActs = document.createElement('div');
    segActs.className = 'mh-look-segacts';
    if (bgFileLabel) { recordOrigNode(bgFileLabel); setMobileLabel(bgFileLabel, '更换壁纸'); segActs.appendChild(bgFileLabel); }
    if (pickBgColor) { recordOrigNode(pickBgColor); setMobileLabel(pickBgColor, '切换纯色'); segActs.appendChild(pickBgColor); }
    if (removeBg) { recordOrigNode(removeBg); setMobileLabel(removeBg, '移除壁纸'); segActs.appendChild(removeBg); }
    wallWrap.appendChild(segActs);

    var rZoom = sliderRowOf('sldBgZoom');
    var rPosX = sliderRowOf('sldBgPosX');
    var rPosY = sliderRowOf('sldBgPosY');
    var rMask = sliderRowOf('sldMask');
    var rBlur = sliderRowOf('sldScrimBlur');
    var rSat = sliderRowOf('sldSat');
    var rBri = sliderRowOf('sldBri');
    var rCont = sliderRowOf('sldCont');
    [rZoom, rPosX, rPosY, rMask, rBlur, rSat, rBri, rCont].forEach(recordOrigNode);

    wallWrap.appendChild(makeLookSection('取景与裁切', '调整壁纸放大比例与视觉焦点，始终铺满不留边', [rZoom, rPosX, rPosY]));
    wallWrap.appendChild(makeLookSection('氛围与可读性', '20% 为原图；往左提亮、往右压暗保护文字', [rMask, rBlur]));
    wallWrap.appendChild(makeLookSection('画面调色', '微调壁纸色彩倾向与对比层次，100% 为原图', [rSat, rBri, rCont]));
    wallCard.insertBefore(wallWrap, bgActions || wallCard.firstChild);

    // Card 1: 玻璃与配色
    var glassCard = cards[1];
    var glassActions = glassCard.querySelector(':scope > .actions');
    var pickGlassColor = document.getElementById('pickGlassColor');
    var pickAccent = document.getElementById('pickAccent');
    var rAlpha = sliderRowOf('sldCardAlpha');
    var rRadius = sliderRowOf('sldRadius');
    var autoAccentLbl = document.getElementById('autoAccent') ? document.getElementById('autoAccent').closest('label.check') : null;
    var inkRow = glassCard.querySelector('.inkrow');
    [rAlpha, rRadius, pickGlassColor, pickAccent, autoAccentLbl, inkRow].forEach(recordOrigNode);

    var glassWrap = document.createElement('div');
    glassWrap.className = 'mh-look-subwrap mh-look-mobile-only';
    glassWrap.appendChild(createLookPreviewCard('glass'));
    glassWrap.appendChild(makeLookSection('通透与形态', '0% 为极致全透，圆角统一控制卡片与面板弧度', [rAlpha, rRadius]));

    var colorNodes = [];
    if (pickGlassColor) { pickGlassColor.classList.add('mh-swatch-row'); colorNodes.push(pickGlassColor); }
    if (pickAccent) { pickAccent.classList.add('mh-swatch-row'); colorNodes.push(pickAccent); }
    if (autoAccentLbl) { autoAccentLbl.classList.add('mh-switch-row'); colorNodes.push(autoAccentLbl); }
    if (inkRow) {
      var inkLbl = inkRow.querySelector('.inkrow-l');
      if (inkLbl) setMobileLabel(inkLbl, '字色方案');
      colorNodes.push(inkRow);
    }
    glassWrap.appendChild(makeLookSection('色彩与字色', '自定义玻璃釉色、强调色与深浅字色方案', colorNodes));
    glassCard.insertBefore(glassWrap, glassActions || glassCard.firstChild);

    // Card 2: 阅读器背景
    var readerCard = cards[2];
    var rbgHead = document.createElement('div');
    rbgHead.className = 'mh-look-sechead mh-look-mobile-only';
    var rbB = document.createElement('b');
    rbB.textContent = '纸色与护眼背景';
    var rbP = document.createElement('p');
    rbP.textContent = '选择阅读漫画时的页面底色，与阅读器内菜单实时同步';
    rbgHead.appendChild(rbB);
    rbgHead.appendChild(rbP);
    readerCard.insertBefore(rbgHead, readerCard.firstChild);

    // Card 3: 播放器栏外观
    var playerCard = cards[3];
    var pdHead = document.createElement('div');
    pdHead.className = 'mh-look-sechead mh-look-mobile-only';
    var pdB = document.createElement('b');
    pdB.textContent = '上下控制栏外观';
    var pdP = document.createElement('p');
    pdP.textContent = '控制播放器上下栏透明度与明暗底色，0% 为全透贴合画面';
    pdHead.appendChild(pdB);
    pdHead.appendChild(pdP);
    playerCard.insertBefore(pdHead, playerCard.firstChild);

    syncLookPreviews();
  }

  function syncLookDrilldown() {
    var state = M.state;
    var tabLook = document.getElementById('tab-look');
    if (!tabLook) return;
    var presetTray = tabLook.querySelector('.presettray');
    var cards = tabLook.querySelectorAll('.lookgrid > .lookcard');

    if (!M.isMobileNow()) {
      restoreDesktopLookLayout();
      if (state.lookNavEl) state.lookNavEl.hidden = true;
      tabLook.removeAttribute('data-mh-level');
      if (presetTray) presetTray.removeAttribute('data-mh-look-hidden');
      for (var i = 0; i < cards.length; i += 1) cards[i].removeAttribute('data-mh-look-hidden');
      return;
    }

    enhanceMobileLookSubpages();

    var sub = state.lookSub;
    tabLook.setAttribute('data-mh-level', sub ? '2' : '1');
    var nav = ensureLookNav();

    var setHide = function (el, hide) {
      if (!el) return;
      var want = hide ? '1' : '0';
      if (el.getAttribute('data-mh-look-hidden') !== want) el.setAttribute('data-mh-look-hidden', want);
    };

    if (!sub) {
      setHide(presetTray, false);
      for (var c = 0; c < cards.length; c += 1) setHide(cards[c], true);
      if (nav) {
        nav.hidden = false;

        var hasBg = document.body.classList.contains('has-bg');
        var wallSummary = hasBg
          ? ('已设壁纸 · 缩放 ' + readTextById('valBgZoom', '铺满') + ' · 遮罩 ' + readTextById('valMask', '54%'))
          : '当前使用纯色底 · 点击上传或调整';

        var toneOn = document.querySelector('#inkMode button.on');
        var toneLabel = toneOn ? toneOn.textContent.trim() : '自动';
        var glassSummary = '玻璃 ' + readTextById('valCardAlpha', '14%')
          + ' · 圆角 ' + readTextById('valRadius', '16px')
          + ' · ' + toneLabel;

        var rbgOn = document.querySelector('#readerBgPick .rbgdot.on span');
        var rbgSummary = rbgOn ? ('当前：' + rbgOn.textContent.trim()) : '选择纸色与护眼背景';

        var pdToneOn = document.querySelector('#pdBarTone button.on');
        var pdSummary = '栏不透明度 ' + readTextById('valPdBarAlpha', '0%')
          + (pdToneOn ? (' · ' + pdToneOn.textContent.trim()) : '');

        var lookKey = [hasBg ? 1 : 0, wallSummary, glassSummary, rbgSummary, pdSummary].join('|');
        if (state.lookNavKey === lookKey && nav.children.length > 0) return;
        state.lookNavKey = lookKey;
        nav.textContent = '';

        var g1 = document.createElement('div');
        g1.className = 'mh-nav-group';
        g1.appendChild(makeNavRow({ icon: M.icon('image'), title: '壁纸与画面', sub: wallSummary, onClick: function () { openLookSub('wall'); } }));
        g1.appendChild(makeNavRow({ icon: M.icon('palette'), title: '玻璃与配色', sub: glassSummary, onClick: function () { openLookSub('glass'); } }));
        g1.appendChild(makeNavRow({ icon: M.icon('book'), title: '阅读器背景', sub: rbgSummary, onClick: function () { openLookSub('reader'); } }));
        g1.appendChild(makeNavRow({ icon: M.icon('play'), title: '播放器栏外观', sub: pdSummary, onClick: function () { openLookSub('player'); } }));
        nav.appendChild(g1);

        var g2 = document.createElement('div');
        g2.className = 'mh-nav-group';
        g2.appendChild(makeNavRow({
          icon: M.icon('reset'),
          title: '恢复默认外观',
          sub: '重置预设、配色并移除自定义壁纸',
          danger: true,
          noChevron: true,
          onClick: function () { M.clickById('resetLook'); },
        }));
        nav.appendChild(g2);
      }
    } else {
      setHide(presetTray, true);
      if (nav) nav.hidden = true;
      var activeIdx = LOOK_SUB_META[sub] ? LOOK_SUB_META[sub].cardIdx : -1;
      for (var k = 0; k < cards.length; k += 1) setHide(cards[k], k !== activeIdx);
      syncLookPreviews();
    }
  }

  function openLookSub(key) {
    M.state.lookSub = key;
    syncLookDrilldown();
    var subIdx = LOOK_SUB_META[key] ? LOOK_SUB_META[key].cardIdx : -1;
    var subCards = document.querySelectorAll('#tab-look .lookgrid > .lookcard');
    if (subIdx >= 0 && subCards[subIdx] && window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(subCards[subIdx], { axis: 'x', dir: 1, dist: 14, ms: 190, from: .25 });
    }
    if (M.enhanceMobileSliders) M.enhanceMobileSliders();
    if (M.syncTopBar) M.syncTopBar();
    if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
    M.scrollMainTop();
  }

  M.LOOK_SUB_META = LOOK_SUB_META;
  M.makeNavRow = makeNavRow;
  M.syncLookPreviews = syncLookPreviews;
  M.syncLookDrilldown = syncLookDrilldown;
})(typeof globalThis !== 'undefined' ? globalThis : window);
