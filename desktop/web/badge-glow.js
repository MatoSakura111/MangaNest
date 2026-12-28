/* badge-glow.js: self-check health strip */
(function () {
  'use strict';
  if (typeof document === 'undefined') return;
  if (window.__mhBadgeGlow) return;
  window.__mhBadgeGlow = true;

  var HIST_KEY = 'mh_sc_hist';
  var HIST_MAX = 30;
  var lastSig = '';
  var scTimer = 0;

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

  function scheduleSc() {
    if (scTimer) return;
    scTimer = setTimeout(function () {
      scTimer = 0;
      scanSelfcheck();
    }, 150);
  }

  var SC_SEL = '.scpanel, .scrow, #selfCheckList, #spdrawer';

  function nodeTouches(n, sel) {
    if (!n || n.nodeType !== 1) return false;
    try {
      return !!(n.matches(sel) || n.querySelector(sel));
    } catch (e) { return false; }
  }

  function onMutations(muts) {
    var needSc = false;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      var t = m.target;
      var el = (t && t.nodeType === 1) ? t : (t && t.parentElement);
      if (el && el.closest && el.closest('.scpanel')) needSc = true;
      if (m.type === 'childList' && m.addedNodes) {
        for (var j = 0; j < m.addedNodes.length; j++) {
          if (nodeTouches(m.addedNodes[j], SC_SEL)) needSc = true;
        }
      }
    }
    if (needSc) scheduleSc();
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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
