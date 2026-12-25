/** MangaNest Web Mobile — Detail adapter (thin, non-destructive).
 * Never moves/clones/hides desktop layout nodes; CSS Grid lays out original
 * DOM. JS only marks .mh-dpage, swaps the .mhead back icon in place, tags
 * secondary head buttons/titles .mh-d-subhide, guards fresh-modal auto-scroll.
 * Targets: .modal.anidetail, .modal.anosrcp, .pd-split (not nested .anosrchost .anosrcp).
 * Stub-DOM friendly: no closest, guarded DOM APIs. */
(function (root) {
  'use strict'; var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});
  var SCROLL_GUARD_MS = 900, PIN_DELAYS = [50, 120, 250, 450, 750];
  var BACK_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="M11 18l-6-6 6-6"/></svg>';
  var SCROLL_PIN_SELS = ['.mbody', '.modalbox', '.dlrightbody', '.pd-right', '.osbody']; var TARGET_SELS = ['.modal.anidetail', '.modal.anosrcp', '.pd-split', '.anosrchost > .anosrcp.osslim'];
  var BACK_SELS = ['.mh-d-mainback', '[data-a="detback"]', '[data-a="back"]', '[data-a="close"]']; var HEAD_MARKS = ['anidetail', 'anosrcp', 'anosrchost', 'pd-split', 'mh-dpage', 'mhead', 'mbody'];
  function currentDocument() { return root.document || (typeof document !== 'undefined' ? document : null); }
  function isMobile() { return !!(M && typeof M.isMobileNow === 'function' && M.isMobileNow()); }
  function hasClass(el, cls) {
    try { return !!(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls)); }
    catch (e) { return false; }
  }
  function addClass(el, cls) { try { if (el && el.classList) el.classList.add(cls); } catch (e) { /* ignore */ } }
  function removeClass(el, cls) { try { if (el && el.classList) el.classList.remove(cls); } catch (e) { /* ignore */ } }
  function qs(el, sel) {
    try { return el && typeof el.querySelector === 'function' ? el.querySelector(sel) : null; }
    catch (e) { return null; }
  }
  function qsa(el, sel) {
    try {
      if (!el || typeof el.querySelectorAll !== 'function') return [];
      var list = el.querySelectorAll(sel);
      return list ? Array.prototype.slice.call(list) : [];
    } catch (e) { return []; }
  }
  function parentElementOf(node) { var p = node && node.parentNode; return p && p.nodeType === 1 ? p : null; }
  function hasAncestorClass(el, cls) {
    var p = parentElementOf(el);
    while (p) { if (hasClass(p, cls)) return true; p = parentElementOf(p); }
    return false;
  }
  function findPageAncestor(el) {
    var p = el;
    while (p && p.nodeType === 1) { if (hasClass(p, 'mh-dpage')) return p; p = parentElementOf(p); }
    return null;
  }
  function pushUnique(arr, item) { if (item && arr.indexOf(item) < 0) arr.push(item); }

  /* Target discovery */
  function isTargetMatch(el) {
    if (!el || !el.classList) return false;
    if (hasClass(el, 'anidetail') && hasClass(el, 'modal')) return true;
    if (hasClass(el, 'anosrcp') && hasClass(el, 'modal')) return true;
    return hasClass(el, 'pd-split');
  }
  function isSkippedTarget(el) {
    if (!el || !el.classList) return true;
    if (hasClass(el, 'anifinder')) return true;
    /* Search-page embedded .anosrcp.osslim is the page root itself, unless it
       already lives inside a detail page (.ondetail-dlg) that owns .mh-dpage. */
    if (hasClass(el, 'anosrcp') && hasAncestorClass(el, 'anosrchost')) {
      return hasAncestorClass(el, 'mh-dpage') || hasAncestorClass(el, 'anidetail') || hasAncestorClass(el, 'pd-split');
    }
    return hasAncestorClass(el, 'mh-dpage');
  }
  function collectTargets(scope) {
    var out = [];
    if (!scope) return out;
    if (isTargetMatch(scope)) pushUnique(out, scope);
    for (var s = 0; s < TARGET_SELS.length; s += 1) {
      var list = qsa(scope, TARGET_SELS[s]);
      for (var i = 0; i < list.length; i += 1) pushUnique(out, list[i]);
    }
    return out;
  }
  function collectMarked(scope) {
    var out = [];
    if (!scope) return out;
    if (hasClass(scope, 'mh-dpage')) pushUnique(out, scope);
    var list = qsa(scope, '.mh-dpage');
    for (var i = 0; i < list.length; i += 1) pushUnique(out, list[i]);
    return out;
  }

  /* Header / back button */
  function isNestedInOtherScope(el, box) {
    var p = parentElementOf(el);
    while (p && p !== box) {
      if (hasClass(p, 'anosrchost') || hasClass(p, 'anosrcp')) return true;
      p = parentElementOf(p);
    }
    return false;
  }
  function childByClass(el, cls) {
    if (!el) return null;
    var kids = el.children;
    if (!kids) return null;
    for (var i = 0, n = kids.length; i < n; i += 1) {
      var k = kids[i] || (typeof kids.item === 'function' ? kids.item(i) : null);
      if (k && hasClass(k, cls)) return k;
    }
    return null;
  }
  function findHead(box) {
    /* Strict direct-child lookup: a .mhead that is a direct child of box, or
       of a direct-child .modalbox chain of box. No deep querySelector grab,
       so .mhead nested in body/panels (.mbody etc.) never matches. */
    var cur = box;
    while (cur) {
      var direct = childByClass(cur, 'mhead');
      if (direct) return direct;
      cur = childByClass(cur, 'modalbox');
    }
    return null;
  }
  function findBackButton(head) {
    if (!head) return null;
    for (var s = 0; s < BACK_SELS.length; s += 1) {
      var hit = qs(head, BACK_SELS[s]);
      if (hit) return hit;
    }
    var btns = qsa(head, 'button');
    for (var i = 0; i < btns.length; i += 1) {
      var da = null;
      try { da = btns[i] && typeof btns[i].getAttribute === 'function' ? btns[i].getAttribute('data-a') : null; } catch (e) { da = null; }
      if (da === 'detback' || da === 'back' || da === 'close') return btns[i];
    }
    return null;
  }
  function backIconIntact(btn) {
    if (!btn || btn.__mhBackSet !== true) return false;
    var html = '';
    try { html = typeof btn.innerHTML === 'string' ? btn.innerHTML : ''; } catch (e) { html = ''; }
    if (!html) return false;
    return html.indexOf('<svg') >= 0 && html.indexOf('M19 12H5') >= 0;
  }
  function applyMainBack(box, btn) {
    if (!btn || !btn.classList) return;
    if (!btn.__mhBackOrig) {
      var origHtml = '';
      try { origHtml = typeof btn.innerHTML === 'string' ? btn.innerHTML : ''; } catch (e) { origHtml = ''; }
      var g = typeof btn.getAttribute === 'function' ? btn.getAttribute.bind(btn) : null;
      btn.__mhBackOrig = { html: origHtml, aria: g ? g('aria-label') : null, title: g ? g('title') : null };
    }
    removeClass(btn, 'mh-d-subhide');
    addClass(btn, 'mh-d-mainback');
    addClass(btn, 'mh-d-backbtn');
    box.__mhBackBtn = btn;
    if (!backIconIntact(btn)) {
      try { btn.innerHTML = BACK_SVG; } catch (e) { /* ignore */ }
      btn.__mhBackSet = true;
    }
    if (typeof btn.setAttribute === 'function') {
      try { btn.setAttribute('aria-label', '返回'); btn.setAttribute('title', '返回'); } catch (e) { /* ignore */ }
    }
  }
  function applyHead(box) {
    /* Player split view keeps its own header (#pdClose etc.): never add the
       floating back button here — CSS would render it inline over content. */
    if (hasClass(box, 'pd-split')) {
      var btnPd = box.__mhBackBtn || qs(box, '.mh-d-mainback');
      if (btnPd) restoreBackBtn(btnPd);
      var subsPd = box.__mhSubHides || [];
      for (var k = 0; k < subsPd.length; k += 1) removeClass(subsPd[k], 'mh-d-subhide');
      try { delete box.__mhBackBtn; delete box.__mhSubHides; } catch (e0) { /* ignore */ }
      return;
    }
    var head = findHead(box);
    if (!head) return;
    var btn = findBackButton(head);
    if (!btn) return;
    applyMainBack(box, btn);
    var subs = box.__mhSubHides || (box.__mhSubHides = []);
    var btns = qsa(head, 'button');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      if (!b || b === btn || !b.classList) continue;
      addClass(b, 'mh-d-subhide');
      pushUnique(subs, b);
    }
    var bs = qsa(head, 'b');
    for (var j = 0; j < bs.length; j += 1) {
      var t = bs[j];
      if (!t || !t.classList) continue;
      addClass(t, 'mh-d-subhide');
      pushUnique(subs, t);
    }
  }

  /* Anti auto-scroll guard */
  function isHiddenBox(box) {
    try {
      if (typeof box.getClientRects === 'function') return box.getClientRects().length === 0;
      if (box.offsetParent !== undefined) {
        if (box.offsetParent !== null) return false;
        if (typeof root.getComputedStyle === 'function') {
          var cs = root.getComputedStyle(box);
          if (cs && cs.position === 'fixed') return false;
        }
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }
  function guardWindowActive(box) {
    if (!box || !box.__mhOpenInit || box.__mhUserScrolled) return false;
    return (Date.now() - (box.__mhOpenedAt || 0)) < SCROLL_GUARD_MS;
  }
  function zeroScrollTop(el) { try { if (el && el.scrollTop) el.scrollTop = 0; } catch (e) { /* ignore */ } }
  function pinTopNow(box) {
    if (!box || box.__mhUserScrolled) return;
    zeroScrollTop(box);
    for (var s = 0; s < SCROLL_PIN_SELS.length; s += 1) {
      var list = qsa(box, SCROLL_PIN_SELS[s]);
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i] !== box) zeroScrollTop(list[i]);
      }
    }
  }
  function schedulePin(box) {
    var run = function () {
      if (box.isConnected === false || !guardWindowActive(box)) return;
      pinTopNow(box);
    };
    if (typeof root.requestAnimationFrame === 'function') {
      try { root.requestAnimationFrame(run); } catch (e) { /* ignore */ }
    }
    if (typeof root.setTimeout === 'function') {
      var fire = function (delay) { try { root.setTimeout(run, delay); } catch (e) { /* ignore */ } };
      for (var i = 0; i < PIN_DELAYS.length; i += 1) fire(PIN_DELAYS[i]);
    }
  }
  function bindUserScroll(box) {
    if (!box || box.__mhTouchBound || typeof box.addEventListener !== 'function') return;
    box.__mhTouchBound = true;
    var mark = function () { box.__mhUserScrolled = true; };
    var evs = ['touchstart', 'wheel', 'pointerdown'];
    for (var i = 0; i < evs.length; i += 1) {
      try { box.addEventListener(evs[i], mark, { passive: true, capture: true }); }
      catch (e1) { try { box.addEventListener(evs[i], mark, true); } catch (e2) { /* ignore */ } }
    }
  }
  var scrollCaptureInstalled = false;
  function installScrollCapture() {
    if (scrollCaptureInstalled || root.__mhDetailScrollCap) return;
    if (typeof root.addEventListener !== 'function') return;
    var onScroll = function (ev) {
      var t = ev && ev.target;
      if (!t || t.nodeType !== 1) return;
      var page = findPageAncestor(t);
      if (!page || !guardWindowActive(page)) return;
      if (t.scrollTop) {
        try { t.scrollTop = 0; } catch (e) { /* ignore */ }
        pinTopNow(page);
      }
    };
    var ok = false;
    try { root.addEventListener('scroll', onScroll, true); ok = true; }
    catch (e) { try { root.addEventListener('scroll', onScroll, { capture: true, passive: true }); ok = true; } catch (e2) { /* ignore */ } }
    if (ok) { scrollCaptureInstalled = true; root.__mhDetailScrollCap = true; }
  }
  function installScrollIntoViewGuard() {
    var El = root.Element;
    if (!El || !El.prototype || typeof El.prototype.scrollIntoView !== 'function') return;
    var orig = El.prototype.scrollIntoView;
    if (orig.__mhDetailGuard) return;
    var patched = function () {
      try { var page = findPageAncestor(this); if (page && guardWindowActive(page)) return; } catch (e) { /* fall through */ }
      return orig.apply(this, arguments);
    };
    patched.__mhDetailGuard = true;
    try { El.prototype.scrollIntoView = patched; } catch (e) { /* ignore */ }
  }

  /* Apply / restore */
  function applyMobile(box) {
    if (!box || !box.classList) return;
    var hidden = isHiddenBox(box);
    if (!box.__mhOpenInit || (box.__mhWasHidden && !hidden)) {
      box.__mhOpenInit = true;
      box.__mhOpenedAt = Date.now();
      box.__mhUserScrolled = false;
      box.__mhWasHidden = hidden;
      box.__mhPinScheduled = false;
    } else if (hidden) {
      box.__mhWasHidden = true;
    }
    addClass(box, 'mh-dpage');
    bindUserScroll(box);
    applyHead(box);
    if (!guardWindowActive(box)) return;
    pinTopNow(box);
    if (box.__mhPinScheduled) return;
    box.__mhPinScheduled = true;
    schedulePin(box);
  }
  function restoreBackBtn(btn) {
    if (!btn) return;
    var orig = btn.__mhBackOrig;
    if (orig) {
      try { btn.innerHTML = orig.html == null ? '' : orig.html; } catch (e0) { /* ignore */ }
      if (typeof btn.removeAttribute === 'function' && typeof btn.setAttribute === 'function') {
        try {
          if (orig.aria == null) btn.removeAttribute('aria-label'); else btn.setAttribute('aria-label', orig.aria);
          if (orig.title == null) btn.removeAttribute('title'); else btn.setAttribute('title', orig.title);
        } catch (e1) { /* ignore */ }
      }
      try { delete btn.__mhBackOrig; } catch (e2) { btn.__mhBackOrig = null; }
    }
    removeClass(btn, 'mh-d-mainback');
    removeClass(btn, 'mh-d-backbtn');
    try { delete btn.__mhBackSet; } catch (e3) { btn.__mhBackSet = false; }
  }
  function restoreDetail(box) {
    if (!box || !box.classList) return;
    removeClass(box, 'mh-dpage');
    restoreBackBtn(box.__mhBackBtn || qs(box, '.mh-d-mainback'));
    var subs = box.__mhSubHides || [];
    for (var i = 0; i < subs.length; i += 1) removeClass(subs[i], 'mh-d-subhide');
    var leftovers = qsa(box, '.mh-d-subhide');
    for (var j = 0; j < leftovers.length; j += 1) removeClass(leftovers[j], 'mh-d-subhide');
    try {
      delete box.__mhBackBtn; delete box.__mhSubHides; delete box.__mhOpenInit;
      delete box.__mhOpenedAt; delete box.__mhUserScrolled; delete box.__mhWasHidden; delete box.__mhPinScheduled;
    } catch (e4) { /* ignore */ }
  }
  function normalizeDetailDom(scope) {
    var doc = currentDocument();
    scope = scope || doc;
    var done = [];
    if (!scope) return done;
    if (!isMobile()) {
      var all = collectMarked(scope);
      var targets = collectTargets(scope);
      for (var t = 0; t < targets.length; t += 1) pushUnique(all, targets[t]);
      for (var i = 0; i < all.length; i += 1) { restoreDetail(all[i]); done.push(all[i]); }
      return done;
    }
    var boxes = collectTargets(scope);
    for (var j = 0; j < boxes.length; j += 1) {
      if (isSkippedTarget(boxes[j])) continue;
      applyMobile(boxes[j]);
      done.push(boxes[j]);
    }
    return done;
  }

  /* Observer / boot */
  function nodeTouchesDetail(node) {
    if (!node || node.nodeType !== 1) return false;
    for (var m = 0; m < HEAD_MARKS.length; m += 1) if (hasClass(node, HEAD_MARKS[m])) return true;
    var up = parentElementOf(node);
    while (up) {
      for (var u = 0; u < HEAD_MARKS.length; u += 1) if (hasClass(up, HEAD_MARKS[u])) return true;
      up = parentElementOf(up);
    }
    var sels = ['.modal.anidetail', '.anosrcp', '.anosrchost', '.pd-split', '.mhead', '.mbody'];
    for (var s = 0; s < sels.length; s += 1) if (qs(node, sels[s])) return true;
    return false;
  }
  var scanTimer = null;
  function scheduleScan() {
    if (scanTimer !== null || typeof root.setTimeout !== 'function') return;
    try {
      scanTimer = root.setTimeout(function () { scanTimer = null; normalizeDetailDom(null); }, 60);
    } catch (e) { scanTimer = null; }
  }
  var observerInstalled = false;
  function installObserver() {
    var doc = currentDocument();
    if (observerInstalled || !doc || !doc.body || typeof root.MutationObserver !== 'function') return;
    try {
      var mo = new root.MutationObserver(function (mutations) {
        var need = !isMobile() && qsa(doc, '.mh-dpage').length > 0;
        for (var i = 0; !need && mutations && i < mutations.length; i += 1) {
          var nodes = mutations[i].addedNodes || [];
          for (var j = 0; j < nodes.length; j += 1) if (nodeTouchesDetail(nodes[j])) { need = true; break; }
        }
        if (need) scheduleScan();
      });
      mo.observe(doc.body, { childList: true, subtree: true });
      observerInstalled = true;
    } catch (e) { /* ignore */ }
  }
  function boot() {
    var doc = currentDocument();
    if (!doc) return;
    installScrollIntoViewGuard();
    installScrollCapture();
    if (typeof root.addEventListener === 'function') {
      try { root.addEventListener('resize', scheduleScan); root.addEventListener('orientationchange', scheduleScan); } catch (e) { /* ignore */ }
    }
    scheduleScan();
    installObserver();
  }

  M.normalizeDetailDom = normalizeDetailDom;

  var docNow = currentDocument();
  if (docNow) {
    installScrollIntoViewGuard();
    installScrollCapture();
    if (docNow.body) boot();
    else if (typeof docNow.addEventListener === 'function') docNow.addEventListener('DOMContentLoaded', boot);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
