/** 动画选集列表共享组件：按页分段渲染 + 紧凑分页（左抽屉 / 手机窄屏详情）+ 长番速跳。
 *
 *  同一套逻辑服务详情整页（本地剧集 / 在线看）、紧凑态（.pd-split 或手机窄屏详情）、
 *  搜索页在线看（.osslim）与独立在线看弹层：
 *  - 整页每页 25 集（≤ 25 集不显示任何换页控件，100 集正好 4 页）；
 *  - 紧凑态（.pd-split / 手机窄屏详情）每页 18 集（≤ 18 集不显示换页控件）；
 *  - 仅渲染当前页行节点，数百/上千集恒定 O(1) DOM 开销；
 *  - 超过 1 页时：整页在标题行挂紧凑 `‹ 1–25 ▾ ›`、列表底部挂轻量翻页行；
 *    紧凑态只在标题行挂 `‹ 1–18 ▾ ›`，底部不放；
 *    点击段位可打开液态玻璃浮层一键选页或输入集数直达。 */
window.MHEPLIST = (function () {
  var PAGE_FULL = 25;
  var PAGE_SPLIT = 18;

  var openPop = null;
  var openOwner = null;
  var popEsc = null;
  var POP_OUT_MS = 120;

  function isReduced() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }

  function closePop() {
    if (popEsc) {
      var fn = popEsc;
      popEsc = null;
      fn();
    }
    var pop = openPop;
    var owner = openOwner;
    openPop = null;
    openOwner = null;
    if (owner && owner.btn) {
      owner.btn.classList.remove('open');
      owner.btn.setAttribute('aria-expanded', 'false');
    }
    if (pop && pop.parentNode) {
      if (isReduced() || !pop.classList || !pop.classList.contains('on')) {
        pop.parentNode.removeChild(pop);
      } else {
        if (pop.style) pop.style.pointerEvents = 'none';
        pop.classList.remove('on');
        setTimeout(function () {
          if (pop.parentNode) pop.parentNode.removeChild(pop);
        }, POP_OUT_MS);
      }
    }
  }

  document.addEventListener('mousedown', function (ev) {
    if (!openPop) return;
    if (openPop.contains(ev.target)) return;
    if (openOwner && openOwner.btn && openOwner.btn.contains(ev.target)) return;
    closePop();
  }, true);
  window.addEventListener('resize', closePop);
  window.addEventListener('blur', closePop);

  function epNum(epNoOf, items, idx) {
    if (typeof epNoOf === 'function') {
      var n = Number(epNoOf(items[idx], idx));
      if (isFinite(n) && n > 0) return n;
    }
    return idx + 1;
  }

  function rangeText(epNoOf, items, from, to) {
    var a = epNum(epNoOf, items, from);
    var b = epNum(epNoOf, items, to);
    return a === b ? String(a) : (a + '–' + b);
  }

  function scrollRowIntoBox(box, row, ratio) {
    if (!box || !row) return;
    var br = box.getBoundingClientRect();
    var rr = row.getBoundingClientRect();
    var top = box.scrollTop + (rr.top - br.top) - Math.max(24, br.height * (ratio || 0.28));
    box.scrollTop = Math.max(0, Math.round(top));
  }

  function findScrollable(box, listEl) {
    if (box && box.scrollHeight > box.clientHeight + 2) return box;
    var el = listEl && listEl.parentElement;
    while (el && el !== document.body) {
      var ov = getComputedStyle(el).overflowY;
      if ((ov === 'auto' || ov === 'scroll') && el.scrollHeight > el.clientHeight + 2) return el;
      el = el.parentElement;
    }
    return box || null;
  }

  function scrollSectionTop(box, listEl) {
    var sc = findScrollable(box, listEl);
    if (!sc || !listEl) return;
    var card = listEl.closest && listEl.closest('.modal.anidetail');
    var anchor = card && card.querySelector('.dlrightnav');
    if (!anchor || !anchor.getClientRects().length) {
      var osSec = listEl.closest && listEl.closest('.osepssec');
      anchor = osSec && osSec.querySelector('.shelfcap');
    }
    if (!anchor || !anchor.getClientRects().length) anchor = listEl;
    var br = sc.getBoundingClientRect();
    var ar = anchor.getBoundingClientRect();
    var padTop = 6;
    if (card) {
      var head = card.querySelector('.mhead');
      if (head && head.getClientRects().length) {
        var hb = head.getBoundingClientRect();
        if (hb.bottom > br.top && hb.bottom < br.top + 160) {
          padTop = Math.max(padTop, Math.ceil(hb.bottom - br.top) + 6);
        }
      }
    }
    var top = sc.scrollTop + (ar.top - br.top) - padTop;
    sc.scrollTop = Math.max(0, Math.round(top));
  }

  function mount(opts) {
    opts = opts || {};
    var listEl = opts.listEl;
    var slotEl = opts.slotEl || null;
    var items = Array.isArray(opts.items) ? opts.items : [];
    var renderRow = opts.renderRow;
    var epNoOf = opts.epNoOf || null;
    var getScrollBox = typeof opts.getScrollBox === 'function' ? opts.getScrollBox : function () { return null; };
    var onHydrate = typeof opts.onHydrate === 'function' ? opts.onHydrate : null;
    var focusIdx = typeof opts.focusIdx === 'number' ? opts.focusIdx : -1;
    var focusLabel = String(opts.focusLabel || '').trim();
    var autoScroll = !!opts.autoScroll;

    var prev = listEl && listEl._epCtrl;
    var prevSlot = slotEl && slotEl._epCtrl;
    var prevAnchorIdx = (prev && typeof prev._anchorIdx === 'number') ? prev._anchorIdx : -1;
    if (prev) prev.destroy(true);
    if (prevSlot && prevSlot !== prev && typeof prevSlot.destroy === 'function') prevSlot.destroy(true);

    var destroyed = false;
    var hitTimer = 0;
    var hitRow = null;
    var footEl = null;
    var modalEl = (listEl && listEl.closest) ? listEl.closest('.modal') : null;
    var splitMO = null;
    var total = items.length;
    var owner = { btn: null };

    function isSplit() {
      return !!(modalEl && modalEl.classList.contains('pd-split'));
    }

    /* 手机端详情由 web-shim 归一骨架给弹层加 .mh-dpage，选集同样用 18 集/页紧凑分页。 */
    function isCompact() {
      return isSplit() || !!(modalEl && modalEl.classList.contains('mh-dpage'));
    }

    function pageSize() {
      return isCompact() ? PAGE_SPLIT : PAGE_FULL;
    }

    var per = pageSize();
    var pages = Math.max(1, Math.ceil(total / per));
    var curPage = 0;

    if (autoScroll && focusIdx >= 0 && focusIdx < total) {
      curPage = Math.floor(focusIdx / per);
    } else if (prevAnchorIdx >= 0 && prevAnchorIdx < total) {
      curPage = Math.floor(prevAnchorIdx / per);
    }
    if (curPage >= pages) curPage = pages - 1;
    if (curPage < 0) curPage = 0;

    function pageBounds(p) {
      var from = p * per;
      var to = Math.min(total - 1, from + per - 1);
      return { from: from, to: to };
    }

    function flashRow(row) {
      if (!row) return;
      if (hitTimer) { clearTimeout(hitTimer); hitTimer = 0; }
      if (hitRow) hitRow.classList.remove('epjump-hit');
      hitRow = row;
      row.classList.add('epjump-hit');
      hitTimer = setTimeout(function () {
        if (hitRow) hitRow.classList.remove('epjump-hit');
        hitRow = null;
        hitTimer = 0;
      }, 950);
    }

    function openJumpPop(anchorBtn) {
      if (!anchorBtn || destroyed || pages <= 1) return;
      if (openPop && openOwner === owner && owner.btn === anchorBtn) { closePop(); return; }
      closePop();

      var pop = document.createElement('div');
      pop.className = 'epjump-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '选择分段或跳集');

      var maxEp = Math.max(total, epNum(epNoOf, items, total - 1));
      var head = '<div class="epjump-head">'
        + '<span class="epjump-hash" aria-hidden="true">#</span>'
        + '<input class="epjump-in" type="number" min="1" max="' + maxEp + '"'
        + ' inputmode="numeric" placeholder="跳至第…集" aria-label="输入集数">'
        + '<button class="epjump-go" type="button" title="回车直达" aria-label="跳转">'
        + '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M11.5 3.5v3.2a1.8 1.8 0 0 1-1.8 1.8H3.2"/><path d="M5.6 6.1 3.2 8.5l2.4 2.4"/></svg>'
        + '</button></div>';

      var resumeHtml = '';
      if (focusIdx >= 0 && focusIdx < total) {
        var rLab = focusLabel || ('第 ' + epNum(epNoOf, items, focusIdx) + ' 集');
        resumeHtml = '<button class="epjump-resume" type="button" data-epjump-focus>'
          + '<span>回到上次看到</span><em>' + esc(rLab) + '</em></button>';
      }

      var chips = '';
      for (var p = 0; p < pages; p++) {
        var b = pageBounds(p);
        chips += '<button class="epjump-chip' + (p === curPage ? ' on' : '') + '"'
          + ' type="button" data-epjump-page="' + p + '">'
          + esc(rangeText(epNoOf, items, b.from, b.to)) + '</button>';
      }
      pop.innerHTML = head + resumeHtml + '<div class="epjump-grid">' + chips + '</div>';
      document.body.appendChild(pop);

      var tr = anchorBtn.getBoundingClientRect();
      var pw = Math.min(264, Math.max(216, window.innerWidth - 24));
      pop.style.width = pw + 'px';
      var ph = pop.offsetHeight || 200;
      var left = Math.min(window.innerWidth - pw - 12, Math.max(12, tr.left + tr.width / 2 - pw / 2));
      if (isSplit() && tr.right <= window.innerWidth - 12 && tr.right - pw >= 12) {
        left = tr.right - pw;
      }
      var up = false;
      var top = tr.bottom + 8;
      if (top + ph > window.innerHeight - 12 && tr.top - ph - 8 >= 12) {
        top = tr.top - ph - 8;
        up = true;
      }
      if (up) pop.classList.add('up');
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
      requestAnimationFrame(function () {
        if (openPop === pop) pop.classList.add('on');
      });

      openPop = pop;
      openOwner = owner;
      owner.btn = anchorBtn;
      anchorBtn.classList.add('open');
      anchorBtn.setAttribute('aria-expanded', 'true');
      if (typeof escPush === 'function') {
        popEsc = escPush(function () {
          popEsc = null;
          closePop();
        });
      }

      var inp = pop.querySelector('.epjump-in');
      var goBtn = pop.querySelector('.epjump-go');
      function submitInput() {
        var v = inp ? parseInt(inp.value, 10) : NaN;
        if (!isFinite(v) || v <= 0) { if (inp) inp.focus(); return; }
        closePop();
        jumpToEpNo(v);
      }
      if (goBtn) goBtn.onclick = submitInput;
      if (inp) {
        inp.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            submitInput();
          }
        });
        setTimeout(function () { if (openPop === pop) inp.focus(); }, 20);
      }

      pop.addEventListener('click', function (ev) {
        var foc = ev.target.closest && ev.target.closest('[data-epjump-focus]');
        if (foc) {
          closePop();
          jumpToIdx(focusIdx, { highlight: true, ratio: 0.28 });
          return;
        }
        var ch = ev.target.closest && ev.target.closest('[data-epjump-page]');
        if (ch) {
          var pIdx = parseInt(ch.getAttribute('data-epjump-page'), 10);
          closePop();
          if (isFinite(pIdx)) goPage(pIdx, isSplit() ? false : (isCompact() ? 'section' : 'top'));
        }
      });
    }

    function removeFoot() {
      if (footEl && footEl.parentNode) footEl.parentNode.removeChild(footEl);
      footEl = null;
    }

    function paintNav() {
      var b = pageBounds(curPage);
      var rTxt = rangeText(epNoOf, items, b.from, b.to);
      var splitMode = isSplit();
      var compactMode = isCompact();

      /* 零重复分工：
         - 整页模式：右上「共 N 集」旁放「51–75 · 3 / 7 ▾」（选段/输集直达），
           列表底部只放「‹ 上一页」与「下一页 ›」；
         - 紧凑模式（播放态左抽屉 / 手机窄屏详情）：18 集一页，仅右上放
           「‹ 1–18 ▾ ›」（原地翻页 + 选段），底部不放。 */
      if (slotEl) {
        if (pages > 1) {
          slotEl._epOwner = owner;
          slotEl.hidden = false;
          if (compactMode) {
            slotEl.innerHTML = '<div class="eppager-mini" role="group" aria-label="选集分页">'
              + '<button class="eppg-arrow" type="button" data-eppg-prev aria-label="上一页"'
              + (curPage <= 0 ? ' disabled' : '') + '>'
              + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M7.6 2.6 4.2 6l3.4 3.4"/></svg></button>'
              + '<button class="epjump-btn" type="button" data-eppg-pop aria-haspopup="dialog" aria-expanded="false"'
              + '"><span>' + esc(rTxt) + '</span>'
              + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 4.4 6 7.8l3.4-3.4"/></svg></button>'
              + '<button class="eppg-arrow" type="button" data-eppg-next aria-label="下一页"'
              + (curPage >= pages - 1 ? ' disabled' : '') + '>'
              + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.4 2.6 7.8 6l-3.4 3.4"/></svg></button>'
              + '</div>';
            var prevB = slotEl.querySelector('[data-eppg-prev]');
            var nextB = slotEl.querySelector('[data-eppg-next]');
            if (prevB) prevB.onclick = function (ev) { ev.stopPropagation(); goPage(curPage - 1, splitMode ? false : 'section'); };
            if (nextB) nextB.onclick = function (ev) { ev.stopPropagation(); goPage(curPage + 1, splitMode ? false : 'section'); };
          } else {
            slotEl.innerHTML = '<button class="eppg-mid" type="button" data-eppg-pop aria-haspopup="dialog" aria-expanded="false"'
              + '">'
              + '<span>' + esc(rTxt) + '</span><i>·</i><em>' + (curPage + 1) + ' / ' + pages + '</em>'
              + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 4.4 6 7.8l3.4-3.4"/></svg></button>';
          }
          var popB = slotEl.querySelector('[data-eppg-pop]');
          if (popB) popB.onclick = function (ev) { ev.stopPropagation(); openJumpPop(popB); };
        } else {
          slotEl.innerHTML = '';
          slotEl.hidden = true;
          slotEl._epOwner = null;
        }
      }

      if (pages > 1 && !compactMode && listEl && listEl.parentNode) {
        if (!footEl) {
          footEl = document.createElement('div');
          footEl.className = 'eppager-foot';
          footEl.setAttribute('data-eppager-foot', '1');
        }
        if (footEl.parentNode !== listEl.parentNode || footEl.previousSibling !== listEl) {
          listEl.parentNode.insertBefore(footEl, listEl.nextSibling);
        }
        footEl.innerHTML = '<button class="eppg-step" type="button" data-eppg-prev'
          + (curPage <= 0 ? ' disabled' : '') + '>'
          + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M7.6 2.6 4.2 6l3.4 3.4"/></svg>'
          + '<span>上一页</span></button>'
          + '<button class="eppg-step" type="button" data-eppg-next'
          + (curPage >= pages - 1 ? ' disabled' : '') + '>'
          + '<span>下一页</span>'
          + '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.4 2.6 7.8 6l-3.4 3.4"/></svg></button>';
        var fPrev = footEl.querySelector('[data-eppg-prev]');
        var fNext = footEl.querySelector('[data-eppg-next]');
        if (fPrev) fPrev.onclick = function () { goPage(curPage - 1, 'top'); };
        if (fNext) fNext.onclick = function () { goPage(curPage + 1, 'top'); };
      } else {
        removeFoot();
      }
    }

    function paintPage() {
      if (destroyed || !listEl) return;
      if (!total) {
        listEl.innerHTML = '';
        removeFoot();
        if (slotEl) { slotEl.innerHTML = ''; slotEl.hidden = true; slotEl._epOwner = null; }
        return;
      }
      var b = pageBounds(curPage);
      ctrl._anchorIdx = b.from;
      var html = '';
      for (var i = b.from; i <= b.to; i++) html += renderRow(items[i], i);
      listEl.innerHTML = html;
      if (onHydrate) onHydrate(listEl);
      paintNav();
    }

    function goPage(p, scrollMode) {
      if (destroyed || !total) return;
      p = Math.max(0, Math.min(pages - 1, p));
      var mode = scrollMode === true ? (isSplit() ? false : 'top') : scrollMode;
      if (p === curPage && listEl.children.length) {
        if (mode === 'top') { var b0 = getScrollBox(); if (b0) b0.scrollTop = 0; }
        else if (mode === 'section') scrollSectionTop(getScrollBox(), listEl);
        return;
      }
      if (openOwner === owner) closePop();
      var prevPage = curPage;
      curPage = p;
      paintPage();
      if (mode === 'top') { var b1 = getScrollBox(); if (b1) b1.scrollTop = 0; }
      else if (mode === 'section') scrollSectionTop(getScrollBox(), listEl);
      if (p !== prevPage && window.ANIM && ANIM.paneIn) {
        ANIM.paneIn(listEl, { axis: 'x', dir: p > prevPage ? 1 : -1, dist: 16, ms: 190 });
      }
    }

    function ensureIdx(idx) {
      if (destroyed || idx < 0 || idx >= total || !listEl) return null;
      var p = Math.floor(idx / per);
      if (p !== curPage || !listEl.children.length) {
        curPage = p;
        paintPage();
      }
      var local = idx - curPage * per;
      return (listEl.children && listEl.children[local]) || null;
    }

    function jumpToIdx(idx, jOpts) {
      if (destroyed || !total) return null;
      jOpts = jOpts || {};
      idx = Math.max(0, Math.min(total - 1, idx));
      var row = ensureIdx(idx);
      if (!row) return null;
      ctrl._anchorIdx = idx;
      var box = getScrollBox();
      if (box) scrollRowIntoBox(box, row, typeof jOpts.ratio === 'number' ? jOpts.ratio : 0.28);
      else if (row.scrollIntoView) row.scrollIntoView({ block: 'center' });
      if (jOpts.highlight) flashRow(row);
      return row;
    }

    function jumpToEpNo(n) {
      n = Math.floor(Number(n));
      if (!isFinite(n) || n <= 0 || !total) return null;
      var hit = -1;
      for (var i = 0; i < total; i++) {
        if (epNum(epNoOf, items, i) === n) { hit = i; break; }
      }
      if (hit < 0) hit = Math.max(0, Math.min(total - 1, n - 1));
      return jumpToIdx(hit, { highlight: true, ratio: 0.3 });
    }

    function onLayoutShift() {
      if (destroyed || !total) return;
      var nextPer = pageSize();
      if (nextPer === per) return;
      var anchor = (focusIdx >= 0 && focusIdx < total && Math.floor(focusIdx / per) === curPage)
        ? focusIdx
        : curPage * per;
      per = nextPer;
      pages = Math.max(1, Math.ceil(total / per));
      curPage = Math.max(0, Math.min(pages - 1, Math.floor(anchor / per)));
      if (openOwner === owner) closePop();
      paintPage();
    }

    function destroy(keepSlot) {
      if (destroyed) return;
      destroyed = true;
      if (openOwner === owner) closePop();
      if (splitMO) { splitMO.disconnect(); splitMO = null; }
      if (hitTimer) { clearTimeout(hitTimer); hitTimer = 0; }
      removeFoot();
      if (!keepSlot && slotEl && slotEl._epOwner === owner) {
        slotEl.innerHTML = '';
        slotEl.hidden = true;
        slotEl._epOwner = null;
      }
      if (listEl && listEl._epCtrl === ctrl) listEl._epCtrl = null;
      if (slotEl && slotEl._epCtrl === ctrl) slotEl._epCtrl = null;
    }

    var ctrl = {
      _anchorIdx: curPage * per,
      destroy: destroy,
      ensureIdx: ensureIdx,
      jumpToIdx: jumpToIdx,
      jumpToEpNo: jumpToEpNo
    };

    if (!listEl) return ctrl;
    listEl._epCtrl = ctrl;
    if (slotEl) slotEl._epCtrl = ctrl;

    paintPage();

    if (modalEl && typeof MutationObserver === 'function') {
      if (splitMO) { splitMO.disconnect(); splitMO = null; }
      splitMO = new MutationObserver(onLayoutShift);
      splitMO.observe(modalEl, { attributes: true, attributeFilter: ['class'] });
    }

    if (autoScroll && focusIdx >= 4 && focusIdx < total) {
      requestAnimationFrame(function () {
        if (destroyed) return;
        jumpToIdx(focusIdx, { highlight: false, ratio: 0.28 });
      });
    }

    return ctrl;
  }

  return {
    mount: mount,
    closePop: closePop
  };
})();
