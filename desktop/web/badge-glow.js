/* badge-glow.js: self-check health strip + queue total progress ring */
(function () {
  'use strict';
  if (typeof document === 'undefined') return;
  if (window.__mhBadgeGlow) return;
  window.__mhBadgeGlow = true;

  var HIST_KEY = 'mh_sc_hist';
  var HIST_MAX = 30;
  var NS = 'http://www.w3.org/2000/svg';
  var lastSig = '';
  var scTimer = 0;
  var qRaf = 0;

  /* ---------------------- self-check history ---------------------- */

  function readHist() {
    try {
      var raw = localStorage.getItem(HIST_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (n) {
        return n === 0 || n === 1 || n === 2;
      }).slice(-HIST_MAX);
    } catch (e) { return []; }
  }

  function writeHist(arr) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(arr.slice(-HIST_MAX))); } catch (e) { }
  }

  function stateToVal(s) {
    if (s === 'ok') return 0;
    if (s === 'bad') return 2;
    return 1;
  }

  function buildUptime(hist) {
    var box = document.createElement('div');
    box.className = 'sc-uptime';
    var lab = document.createElement('span');
    lab.className = 'sc-up-label';
    lab.textContent = '健康度 · 最近 30 次';
    var bars = document.createElement('div');
    bars.className = 'sc-up-bars';
    var pad = HIST_MAX - hist.length;
    var okN = 0;
    for (var i = 0; i < HIST_MAX; i++) {
      var b = document.createElement('span');
      var v = i < pad ? -1 : hist[i - pad];
      if (v === 0) {
        b.className = 'sc-up-bar ok';
        b.title = '通过';
        okN++;
      } else if (v === 1) {
        b.className = 'sc-up-bar warn';
        b.title = '注意';
      } else if (v === 2) {
        b.className = 'sc-up-bar bad';
        b.title = '失败';
      } else {
        b.className = 'sc-up-bar idle';
        b.title = '暂无记录';
      }
      bars.appendChild(b);
    }
    var pct = document.createElement('span');
    pct.className = 'sc-up-pct';
    pct.textContent = hist.length ? Math.round(okN / hist.length * 100) + '%' : '--';
    box.appendChild(lab);
    box.appendChild(bars);
    box.appendChild(pct);
    return box;
  }

  function scanSelfcheck() {
    var panels = document.querySelectorAll('.scpanel');
    for (var i = 0; i < panels.length; i++) {
      var panel = panels[i];
      var list = panel.querySelector('#selfCheckList') || panel.querySelector('.sclist');
      if (!list || !list.parentNode) continue;
      var rows = panel.querySelectorAll('.scrow');
      if (!rows.length) continue;
      var pending = false;
      var vals = [];
      for (var r = 0; r < rows.length; r++) {
        var s = rows[r].getAttribute('data-s') || '';
        if (s === 'ok' || s === 'bad' || s === 'skip') vals.push(stateToVal(s));
        else pending = true;
      }
      var hist = readHist();
      if (pending) {
        /* a new run is in progress: reset so the finished state records once */
        lastSig = '';
      } else {
        var sig = vals.join(',');
        if (sig && sig !== lastSig) {
          lastSig = sig;
          hist = hist.concat(vals).slice(-HIST_MAX);
          writeHist(hist);
        }
      }
      var key = hist.join(',');
      var existing = panel.querySelector('.sc-uptime');
      if (!existing) {
        var bar = buildUptime(hist);
        bar.setAttribute('data-hist', key);
        list.parentNode.insertBefore(bar, list);
      } else if (existing.getAttribute('data-hist') !== key && existing.parentNode) {
        var nb = buildUptime(hist);
        nb.setAttribute('data-hist', key);
        existing.parentNode.replaceChild(nb, existing);
      }
    }
  }

  /* ---------------------- queue total progress ring ---------------------- */

  function ensureCard(inEl) {
    var card = inEl.querySelector('.qd-total-card');
    if (card) return card;
    card = document.createElement('div');
    card.className = 'qd-total-card';
    card.hidden = true;

    var wrap = document.createElement('div');
    wrap.className = 'qd-ring-wrap';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'qd-total-ring');
    svg.setAttribute('viewBox', '0 0 48 48');
    svg.setAttribute('aria-hidden', 'true');
    var t = document.createElementNS(NS, 'circle');
    t.setAttribute('class', 't');
    t.setAttribute('cx', '24');
    t.setAttribute('cy', '24');
    t.setAttribute('r', '20');
    var p = document.createElementNS(NS, 'circle');
    p.setAttribute('class', 'p');
    p.setAttribute('cx', '24');
    p.setAttribute('cy', '24');
    p.setAttribute('r', '20');
    p.setAttribute('pathLength', '100');
    svg.appendChild(t);
    svg.appendChild(p);
    var num = document.createElement('span');
    num.className = 'qd-ring-num';
    num.textContent = '0%';
    wrap.appendChild(svg);
    wrap.appendChild(num);

    var txt = document.createElement('div');
    txt.className = 'qd-total-txt';
    var tb = document.createElement('b');
    tb.textContent = '队列总进度';
    var ti = document.createElement('i');
    ti.textContent = '正在处理 0 项';
    txt.appendChild(tb);
    txt.appendChild(ti);

    var pct = document.createElement('span');
    pct.className = 'qd-total-pct';
    pct.textContent = '0%';

    card.appendChild(wrap);
    card.appendChild(txt);
    card.appendChild(pct);

    var anchor = inEl.querySelector('#queueBox') || inEl.querySelector('.qd-head');
    if (anchor && anchor.parentNode === inEl) inEl.insertBefore(card, anchor.nextSibling);
    else inEl.appendChild(card);
    return card;
  }

  function updateQueueCard() {
    var inEl = document.querySelector('#dlpage .dlqueue-panel');
    if (!inEl) return;
    var items = inEl.querySelectorAll('.qitem');
    var card = inEl.querySelector('.qd-total-card');
    if (!items.length) {
      if (card) card.hidden = true;
      return;
    }
    card = ensureCard(inEl);
    card.hidden = false;
    var done = 0;
    var running = 0;
    var sum = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.classList.contains('qrow-done')) {
        sum += 1;
        done++;
      } else if (it.classList.contains('qrow-running')) {
        running++;
        var qp = it.querySelector('.qpct');
        var n = qp ? parseInt(qp.textContent, 10) : 0;
        if (!isFinite(n) || n < 0) n = 0;
        if (n > 100) n = 100;
        sum += n / 100;
      }
    }
    if (sum === 0 && done === 0 && running === 0) {
      var m = /(\d+)\s*%/.exec(inEl.textContent || '');
      if (m) sum = Math.min(100, parseInt(m[1], 10) || 0) / 100;
    }
    var p = Math.round(sum / items.length * 100);
    if (!isFinite(p)) p = 0;
    if (p < 0) p = 0;
    if (p > 100) p = 100;

    var ring = card.querySelector('.qd-total-ring');
    if (ring) ring.style.setProperty('--p', String(p));
    var num = card.querySelector('.qd-ring-num');
    if (num) num.textContent = p + '%';
    var pct = card.querySelector('.qd-total-pct');
    if (pct) pct.textContent = p + '%';
    var sub = card.querySelector('.qd-total-txt i');
    if (sub) sub.textContent = '正在处理 ' + running + ' 项';
  }

  function scheduleQueue() {
    if (qRaf) return;
    qRaf = requestAnimationFrame(function () {
      qRaf = 0;
      updateQueueCard();
    });
  }

  function scheduleSc() {
    if (scTimer) return;
    scTimer = setTimeout(function () {
      scTimer = 0;
      scanSelfcheck();
    }, 150);
  }

  var SC_SEL = '.scpanel, .scrow, #selfCheckList, #spdrawer';
  var Q_SEL = '#dlpage, .dlqueue-panel, .qitem, #queueBox, .qd-head, .qpct, .qstate';

  function nodeTouches(n, sel) {
    if (!n || n.nodeType !== 1) return false;
    try {
      return !!(n.matches(sel) || n.querySelector(sel));
    } catch (e) { return false; }
  }

  function onMutations(muts) {
    var needSc = false;
    var needQ = false;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      var t = m.target;
      var el = (t && t.nodeType === 1) ? t : (t && t.parentElement);
      if (el && el.closest) {
        if (el.closest('.scpanel')) needSc = true;
        if (el.closest('#dlpage')) needQ = true;
      }
      if (m.type === 'childList' && m.addedNodes) {
        for (var j = 0; j < m.addedNodes.length; j++) {
          var an = m.addedNodes[j];
          if (nodeTouches(an, SC_SEL)) needSc = true;
          if (nodeTouches(an, Q_SEL)) needQ = true;
        }
      }
    }
    if (needSc) scheduleSc();
    if (needQ) scheduleQueue();
  }

  function init() {
    try {
      var obs = new MutationObserver(onMutations);
      obs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'data-s', 'hidden'],
      });
    } catch (e) { /* ignore */ }
    scheduleSc();
    scheduleQueue();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
