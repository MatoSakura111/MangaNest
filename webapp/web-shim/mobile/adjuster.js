/**
 * MangaNest Web Mobile — Level-3 Zero-Misclick Live Slider Adjuster Sheet
 * and Anime Finder 3-Column Paginated Recommendation Strips.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  var LOOK_SLIDER_HINTS = {
    sldBgZoom: '大于 100% 围绕焦点放大',
    sldBgPosX: '水平取景焦点',
    sldBgPosY: '垂直取景焦点',
    sldMask: '20% 原图 · 左亮右暗',
    sldScrimBlur: '默认 0px 保持通透清晰',
    sldSat: '100% 为原始色彩',
    sldBri: '100% 为原始亮度',
    sldCont: '100% 为原始对比',
    sldCardAlpha: '0% 为极致全透画布',
    sldRadius: '卡片与面板圆角弧度',
    pdBarAlpha: '0% 全透 · 100% 实心',
  };

  var SLIDER_PRESETS = {
    sldBgZoom: [{ label: '铺满', val: 100 }, { label: '115%', val: 115 }, { label: '130%', val: 130 }, { label: '150%', val: 150 }, { label: '180%', val: 180 }],
    sldBgPosX: [{ label: '左 0%', val: 0 }, { label: '25%', val: 25 }, { label: '居中', val: 50 }, { label: '75%', val: 75 }, { label: '右 100%', val: 100 }],
    sldBgPosY: [{ label: '顶 0%', val: 0 }, { label: '25%', val: 25 }, { label: '居中', val: 50 }, { label: '75%', val: 75 }, { label: '底 100%', val: 100 }],
    sldSat: [{ label: '素雅 60%', val: 60 }, { label: '85%', val: 85 }, { label: '原色 100%', val: 100 }, { label: '鲜艳 125%', val: 125 }, { label: '150%', val: 150 }],
    sldBri: [{ label: '70%', val: 70 }, { label: '85%', val: 85 }, { label: '原亮 100%', val: 100 }, { label: '115%', val: 115 }, { label: '135%', val: 135 }],
    sldCont: [{ label: '柔和 80%', val: 80 }, { label: '原图 100%', val: 100 }, { label: '清晰 115%', val: 115 }, { label: '通透 135%', val: 135 }],
    sldMask: [{ label: '提亮 10%', val: 10 }, { label: '原图 20%', val: 20 }, { label: '轻压 40%', val: 40 }, { label: '标准 54%', val: 54 }, { label: '深暗 75%', val: 75 }],
    sldScrimBlur: [{ label: '清晰 0px', val: 0 }, { label: '微柔 6px', val: 6 }, { label: '轻磨砂 12px', val: 12 }, { label: '柔焦 22px', val: 22 }, { label: '重模糊 36px', val: 36 }],
    sldRadius: [{ label: '直角 0px', val: 0 }, { label: '微圆 8px', val: 8 }, { label: '适中 12px', val: 12 }, { label: '标准 16px', val: 16 }, { label: '大圆角 24px', val: 24 }],
    sldCardAlpha: [{ label: '全透 0%', val: 0 }, { label: '极薄 10%', val: 10 }, { label: '轻透 20%', val: 20 }, { label: '标准 35%', val: 35 }, { label: '厚玻璃 60%', val: 60 }],
    pdBarAlpha: [{ label: '全透 0%', val: 0 }, { label: '25%', val: 25 }, { label: '50%', val: 50 }, { label: '75%', val: 75 }, { label: '实心 100%', val: 100 }],
    sldProgressKeep: [{ label: '10 条', val: 10 }, { label: '25 条', val: 25 }, { label: '50 条', val: 50 }, { label: '100 条', val: 100 }],
  };

  function ensureAdjustSheet() {
    var state = M.state;
    if (state.adjustEl) return state.adjustEl;
    var wrap = document.createElement('div');
    wrap.id = 'mhAdjustSheet';
    wrap.className = 'mh-adjust';
    wrap.hidden = true;
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');

    var scrim = document.createElement('div');
    scrim.className = 'mh-adjust-scrim';
    scrim.addEventListener('click', closeAdjustSheet);

    var panel = document.createElement('div');
    panel.className = 'mh-adjust-panel';

    wrap.appendChild(scrim);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);

    state.adjustEl = wrap;
    state.adjustPanelEl = panel;
    return wrap;
  }

  function closeAdjustSheet() {
    var state = M.state;
    if (!state.adjustEl || !state.adjustOpen) return;
    state.adjustOpen = false;
    if (Array.isArray(state.adjustStopTimers) && state.adjustStopTimers.length) {
      for (var i = 0; i < state.adjustStopTimers.length; i += 1) {
        try { state.adjustStopTimers[i](); } catch (e) { }
      }
      state.adjustStopTimers = [];
    }
    var target = state.adjustTarget;
    state.adjustTarget = null;
    if (target && target.input) {
      target.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    state.adjustEl.classList.remove('open');
    if (M.syncBodySheetLock) M.syncBodySheetLock();
    setTimeout(function () {
      if (!state.adjustOpen && state.adjustEl) state.adjustEl.hidden = true;
    }, 220);
    if (M.scheduleSync) M.scheduleSync(['look', 'lookPreview', 'settings', 'history']);
  }

  function applyRangeValue(input, nextVal, commit) {
    var min = parseFloat(input.min);
    var max = parseFloat(input.max);
    var step = parseFloat(input.step) || 1;
    if (!isFinite(min)) min = 0;
    if (!isFinite(max)) max = 100;
    var snapped = Math.round((nextVal - min) / step) * step + min;
    var clamped = Math.max(min, Math.min(max, Math.round(snapped * 1000) / 1000));
    if (String(input.value) !== String(clamped)) {
      input.value = String(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (commit) input.dispatchEvent(new Event('change', { bubbles: true }));
    if (M.syncLookPreviews) M.syncLookPreviews();
    return clamped;
  }

  function openSliderAdjuster(titleText, input, valEl) {
    if (!input) return;
    var state = M.state;
    var wrap = ensureAdjustSheet();
    var panel = state.adjustPanelEl;
    if (Array.isArray(state.adjustStopTimers) && state.adjustStopTimers.length) {
      for (var ti = 0; ti < state.adjustStopTimers.length; ti += 1) {
        try { state.adjustStopTimers[ti](); } catch (e) { }
      }
      state.adjustStopTimers = [];
    }
    panel.textContent = '';

    var min = parseFloat(input.min);
    var max = parseFloat(input.max);
    var step = parseFloat(input.step) || 1;
    if (!isFinite(min)) min = 0;
    if (!isFinite(max)) max = 100;
    var bigStep = (max - min) >= 80 ? Math.max(step, 5) : step;

    var head = document.createElement('div');
    head.className = 'mh-adj-head';
    var hTitle = document.createElement('b');
    hTitle.textContent = titleText || '调整参数';
    var hVal = document.createElement('span');
    hVal.className = 'mh-adj-val';
    hVal.textContent = valEl ? valEl.textContent.trim() : String(input.value);
    var doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'mh-adj-done';
    doneBtn.textContent = '完成';
    doneBtn.addEventListener('click', closeAdjustSheet);
    head.appendChild(hTitle);
    head.appendChild(hVal);
    head.appendChild(doneBtn);
    panel.appendChild(head);

    var ctrlRow = document.createElement('div');
    ctrlRow.className = 'mh-adj-ctrl';
    var minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'mh-adj-step';
    minusBtn.setAttribute('aria-label', '减小');
    minusBtn.textContent = '−';

    var trackWrap = document.createElement('div');
    trackWrap.className = 'mh-adj-track';
    var rail = document.createElement('div');
    rail.className = 'mh-adj-rail';
    var fill = document.createElement('div');
    fill.className = 'mh-adj-fill';
    var thumb = document.createElement('div');
    thumb.className = 'mh-adj-thumb';
    rail.appendChild(fill);
    rail.appendChild(thumb);
    trackWrap.appendChild(rail);

    var plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'mh-adj-step';
    plusBtn.setAttribute('aria-label', '增大');
    plusBtn.textContent = '+';

    ctrlRow.appendChild(minusBtn);
    ctrlRow.appendChild(trackWrap);
    ctrlRow.appendChild(plusBtn);
    panel.appendChild(ctrlRow);

    var presetDefs = SLIDER_PRESETS[input.id] || [];
    var chipNodes = [];
    if (presetDefs.length) {
      var chips = document.createElement('div');
      chips.className = 'mh-adj-chips';
      for (var i = 0; i < presetDefs.length; i += 1) {
        (function (p) {
          var cBtn = document.createElement('button');
          cBtn.type = 'button';
          cBtn.className = 'mh-adj-chip';
          cBtn.textContent = p.label;
          cBtn.dataset.v = String(p.val);
          cBtn.addEventListener('click', function () {
            M.vibrateLight();
            applyRangeValue(input, p.val, true);
            syncVisual();
          });
          chips.appendChild(cBtn);
          chipNodes.push(cBtn);
        })(presetDefs[i]);
      }
      panel.appendChild(chips);
    }

    function syncVisual() {
      var cur = parseFloat(input.value);
      if (!isFinite(cur)) cur = min;
      var pct = max > min ? Math.max(0, Math.min(100, ((cur - min) / (max - min)) * 100)) : 0;
      fill.style.width = pct.toFixed(2) + '%';
      thumb.style.left = pct.toFixed(2) + '%';
      hVal.textContent = valEl ? valEl.textContent.trim() : String(cur);
      minusBtn.disabled = cur <= min;
      plusBtn.disabled = cur >= max;
      for (var k = 0; k < chipNodes.length; k += 1) {
        var pv = parseFloat(chipNodes[k].dataset.v);
        chipNodes[k].classList.toggle('on', Math.abs(pv - cur) < 0.001);
      }
    }

    function bindHoldButton(btn, delta) {
      var holdTimer = 0;
      var repeatTimer = 0;
      var firedHold = false;
      function nudge(commit) {
        var cur = parseFloat(input.value);
        if (!isFinite(cur)) cur = min;
        applyRangeValue(input, cur + delta, commit);
        syncVisual();
      }
      function stop() {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
        if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = 0; }
      }
      if (!Array.isArray(state.adjustStopTimers)) state.adjustStopTimers = [];
      state.adjustStopTimers.push(stop);
      btn.addEventListener('pointerdown', function (ev) {
        ev.preventDefault();
        firedHold = false;
        stop();
        holdTimer = setTimeout(function () {
          firedHold = true;
          M.vibrateLight();
          repeatTimer = setInterval(function () { nudge(false); }, 70);
        }, 340);
      });
      btn.addEventListener('pointerup', function () {
        stop();
        if (!firedHold) { M.vibrateLight(); nudge(true); }
        else input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      btn.addEventListener('pointercancel', stop);
      btn.addEventListener('pointerleave', stop);
    }

    bindHoldButton(minusBtn, -bigStep);
    bindHoldButton(plusBtn, bigStep);

    var dragging = false;
    function scrubAt(clientX, commit) {
      var rect = rail.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      var ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      applyRangeValue(input, min + ratio * (max - min), commit);
      syncVisual();
    }

    trackWrap.addEventListener('pointerdown', function (ev) {
      dragging = true;
      try { trackWrap.setPointerCapture(ev.pointerId); } catch (e) { }
      scrubAt(ev.clientX, false);
    });
    trackWrap.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      scrubAt(ev.clientX, false);
    });
    trackWrap.addEventListener('pointerup', function (ev) {
      if (!dragging) return;
      dragging = false;
      scrubAt(ev.clientX, true);
    });
    trackWrap.addEventListener('pointercancel', function () { dragging = false; });

    syncVisual();
    state.adjustTarget = { input: input, valEl: valEl };
    wrap.hidden = false;
    state.adjustOpen = true;
    if (M.syncBodySheetLock) M.syncBodySheetLock();
    if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
    requestAnimationFrame(function () {
      if (state.adjustOpen && wrap) wrap.classList.add('open');
    });
  }

  function enhanceMobileSliders() {
    if (typeof document === 'undefined') return;
    var rows = document.querySelectorAll('#tab-look .slider-row, #tab-set .ws-slbox');
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var inp = row.querySelector('input[type=range]');
      if (!inp) continue;
      var hintEl = row.querySelector(':scope > .mh-sl-meta .mh-sl-hint');
      if (!M.isMobileNow()) {
        row.classList.remove('mh-sl-tap');
        var metaWrap = row.querySelector(':scope > .mh-sl-meta');
        if (metaWrap) {
          var origLbl = metaWrap.querySelector('label');
          if (origLbl) row.insertBefore(origLbl, metaWrap);
          metaWrap.remove();
        }
        continue;
      }
      row.classList.add('mh-sl-tap');
      if (row.classList.contains('slider-row') && !hintEl) {
        var hintText = LOOK_SLIDER_HINTS[inp.id] || '';
        var lblNode = row.querySelector(':scope > label');
        if (lblNode && hintText) {
          var metaBox = document.createElement('div');
          metaBox.className = 'mh-sl-meta';
          row.insertBefore(metaBox, lblNode);
          metaBox.appendChild(lblNode);
          var spHint = document.createElement('span');
          spHint.className = 'mh-sl-hint';
          spHint.textContent = hintText;
          metaBox.appendChild(spHint);
        }
      }
      if (!row.__mhSlTapBound) {
        row.__mhSlTapBound = true;
        (function (r, input) {
          r.addEventListener('click', function (ev) {
            if (!M.isMobileNow()) return;
            ev.preventDefault();
            ev.stopPropagation();
            var lblEl = r.querySelector('label') || (r.closest('.ws-row') && r.closest('.ws-row').querySelector('.ws-row-t'));
            var valEl = r.querySelector('.val, .ws-slv');
            var title = lblEl ? lblEl.textContent.trim() : '调整参数';
            openSliderAdjuster(title, input, valEl);
          });
        })(row, inp);
      }
    }
  }

  /**
   * Pure 3-column pagination helper for Anime Finder recommendation strips (unit-tested).
   */
  function paginateStripItems(items, perPage) {
    var list = Array.isArray(items) ? items : [];
    var size = Math.max(1, Number(perPage) || 3);
    var pages = [];
    for (var i = 0; i < list.length; i += size) {
      pages.push(list.slice(i, i + size));
    }
    return pages;
  }

  function enhanceAnimeFinderStrips() {
    if (typeof document === 'undefined') return;
    var modal = document.querySelector('.modal.anifinder');
    if (!modal) return;
    var isPhone = !!(M.isMobileNow() && M.state.device.phone);
    var blocks = modal.querySelectorAll('.shelfblock');

    for (var b = 0; b < blocks.length; b += 1) {
      var block = blocks[b];
      var strip = block.querySelector('.srowstrip');
      if (!strip) continue;
      var cells = Array.prototype.slice.call(strip.querySelectorAll('.stripcell'));
      var sig = (isPhone ? 'p3:' : 'd:') + cells.length + ':' + (strip.classList.contains('is-loading') ? 'L' : 'R');
      if (strip.dataset.mhStripSig === sig) continue;
      strip.dataset.mhStripSig = sig;

      var oldPager = block.querySelector('.mh-strip-pager');
      if (oldPager) oldPager.remove();
      var oldDots = block.querySelector('.mh-strip-dots');
      if (oldDots) oldDots.remove();

      if (!isPhone) {
        if (strip.querySelector('.mh-strip-page')) {
          strip.textContent = '';
          for (var r = 0; r < cells.length; r += 1) strip.appendChild(cells[r]);
        }
        strip.classList.remove('mh-paged');
        continue;
      }

      if (!cells.length) continue;
      var chunks = paginateStripItems(cells, 3);
      strip.textContent = '';
      for (var p = 0; p < chunks.length; p += 1) {
        var pageEl = document.createElement('div');
        pageEl.className = 'mh-strip-page';
        for (var c = 0; c < chunks[p].length; c += 1) pageEl.appendChild(chunks[p][c]);
        strip.appendChild(pageEl);
      }
      strip.classList.add('mh-paged');
      strip.scrollLeft = 0;

      var pageCount = chunks.length;
      if (pageCount > 1) {
        var head = block.querySelector('.srowhead');
        var pager = null;
        if (head) {
          pager = document.createElement('span');
          pager.className = 'mh-strip-pager';
          pager.textContent = '1 / ' + pageCount;
          pager.setAttribute('aria-label', '左右滑动翻页');
          var goIcon = head.querySelector('.srowgo');
          if (goIcon) head.insertBefore(pager, goIcon);
          else head.appendChild(pager);
        }

        var dots = document.createElement('div');
        dots.className = 'mh-strip-dots';
        var dotBtns = [];
        for (var di = 0; di < pageCount; di += 1) {
          var db = document.createElement('button');
          db.type = 'button';
          db.className = 'mh-strip-dot' + (di === 0 ? ' on' : '');
          db.setAttribute('aria-label', '第 ' + (di + 1) + ' 页');
          db.dataset.page = String(di);
          dots.appendChild(db);
          dotBtns.push(db);
        }
        block.appendChild(dots);

        (function (st, pg, dWrap, dList, total) {
          var curPage = 0;
          var syncPageUI = function (idx) {
            curPage = Math.max(0, Math.min(total - 1, idx));
            if (pg) pg.textContent = (curPage + 1) + ' / ' + total;
            for (var k = 0; k < dList.length; k += 1) dList[k].classList.toggle('on', k === curPage);
          };
          var goToPage = function (idx) {
            var next = Math.max(0, Math.min(total - 1, idx));
            var w = st.clientWidth;
            if (!w || w <= 0) return;
            try { st.scrollTo({ left: next * w, behavior: 'smooth' }); }
            catch (e) { st.scrollLeft = next * w; }
            syncPageUI(next);
          };
          if (pg) {
            pg.addEventListener('click', function (ev) {
              ev.stopPropagation();
              ev.preventDefault();
              goToPage((curPage + 1) % total);
            });
          }
          dWrap.addEventListener('click', function (ev) {
            ev.stopPropagation();
            var bEl = ev.target && ev.target.closest ? ev.target.closest('.mh-strip-dot') : null;
            if (!bEl) return;
            ev.preventDefault();
            goToPage(parseInt(bEl.dataset.page, 10) || 0);
          });
          var scrollRaf = 0;
          st.addEventListener('scroll', function () {
            if (scrollRaf) return;
            scrollRaf = requestAnimationFrame(function () {
              scrollRaf = 0;
              var w = st.clientWidth;
              if (!w || w <= 0) return;
              syncPageUI(Math.round(st.scrollLeft / w));
            });
          }, { passive: true });
        })(strip, pager, dots, dotBtns, pageCount);
      }
    }
  }

  M.openSliderAdjuster = openSliderAdjuster;
  M.closeAdjustSheet = closeAdjustSheet;
  M.enhanceMobileSliders = enhanceMobileSliders;
  M.paginateStripItems = paginateStripItems;
  M.enhanceAnimeFinderStrips = enhanceAnimeFinderStrips;
})(typeof globalThis !== 'undefined' ? globalThis : window);
