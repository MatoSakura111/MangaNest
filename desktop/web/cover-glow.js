/* Cover-derived oklch() ambient glow for detail modals (zero globals, zero storage). */
(function () {
  'use strict';

  var MODAL_SEL = '.modal.anidetail, .modal.ondetail-dlg, .modal.infobox';
  var COVER_SEL = '.andetcov img, img.cvimg, #onDCover';
  var SAMPLE_SIZE = 16;
  var CACHE_MAX = 120;

  var cache = new Map();
  var canvas = null;
  var ctx = null;
  var pending = new Set();
  var rafId = 0;

  function ensureCanvas() {
    if (canvas) return ctx;
    try {
      canvas = document.createElement('canvas');
      canvas.width = SAMPLE_SIZE;
      canvas.height = SAMPLE_SIZE;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    } catch (e) {
      ctx = null;
    }
    return ctx;
  }

  function srgbToLinear(v) {
    var s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }

  // Convert sRGB pixel to Oklab (L, a, b) for perceptually uniform hue averaging.
  function rgbToOklab(r, g, b) {
    var lr = srgbToLinear(r);
    var lg = srgbToLinear(g);
    var lb = srgbToLinear(b);
    var l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    var m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    var s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    ];
  }

  function cacheSet(key, val) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, val);
    if (cache.size > CACHE_MAX) {
      var oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function sampleImage(img) {
    if (!img || !img.complete || img.naturalWidth === 0) return undefined;
    var key = img.currentSrc || img.src || '';
    if (!key) return null;
    if (cache.has(key)) {
      var hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }

    var c2d = ensureCanvas();
    if (!c2d) return null;

    var data;
    try {
      c2d.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      c2d.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      data = c2d.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    } catch (e) {
      cacheSet(key, null);
      return null;
    }

    var sumA = 0;
    var sumB = 0;
    var sumC = 0;
    var sumW = 0;

    for (var i = 0; i < data.length; i += 4) {
      var alpha = data[i + 3];
      if (alpha < 128) continue;

      var r = data[i];
      var g = data[i + 1];
      var b = data[i + 2];
      var max = Math.max(r, g, b);
      var min = Math.min(r, g, b);
      var sat = max === 0 ? 0 : (max - min) / max;
      var luma = (max + min) / 510;

      // Ignore near-gray, near-white, and near-black pixels.
      if (sat < 0.12 || luma > 0.90 || luma < 0.12) continue;

      var lab = rgbToOklab(r, g, b);
      var chroma = Math.sqrt(lab[1] * lab[1] + lab[2] * lab[2]);
      if (chroma < 0.03) continue;

      var w = chroma * (alpha / 255);
      sumA += lab[1] * w;
      sumB += lab[2] * w;
      sumC += chroma * w;
      sumW += w;
    }

    var result = null;
    if (sumW > 0) {
      var avgA = sumA / sumW;
      var avgB = sumB / sumW;
      var hue = (Math.atan2(avgB, avgA) * 180 / Math.PI + 360) % 360;
      var avgC = sumC / sumW;
      // Keep chroma muted so ambient glow never competes with modal typography.
      var clampedC = Math.max(0.05, Math.min(0.13, avgC * 0.85));
      result = {
        h: Math.round(hue * 10) / 10,
        c: Math.round(clampedC * 1000) / 1000
      };
    }

    cacheSet(key, result);
    return result;
  }

  function clearGlow(modal) {
    if (!modal || !modal.hasAttribute) return;
    if (modal.hasAttribute('data-cover-glow')) {
      modal.removeAttribute('data-cover-glow');
    }
    if (modal.style) {
      modal.style.removeProperty('--cover-glow-h');
      modal.style.removeProperty('--cover-glow-c');
    }
    if (modal.dataset) {
      delete modal.dataset.coverGlowKey;
    }
  }

  function applyGlow(modal, key, color) {
    if (!color) {
      clearGlow(modal);
      return;
    }
    modal.style.setProperty('--cover-glow-h', color.h + 'deg');
    modal.style.setProperty('--cover-glow-c', String(color.c));
    modal.dataset.coverGlowKey = key;
    modal.setAttribute('data-cover-glow', '1');
  }

  function syncModal(modal) {
    if (!modal || !modal.isConnected || modal.hidden) {
      clearGlow(modal);
      return;
    }
    var img = modal.querySelector(COVER_SEL);
    if (!img) {
      clearGlow(modal);
      return;
    }
    var key = img.currentSrc || img.src || '';
    if (!key) {
      clearGlow(modal);
      return;
    }
    if (modal.dataset.coverGlowKey === key && modal.hasAttribute('data-cover-glow')) {
      return;
    }
    if (!img.complete) {
      if (modal.dataset.coverGlowKey && modal.dataset.coverGlowKey !== key) {
        clearGlow(modal);
      }
      return;
    }
    if (img.naturalWidth === 0) {
      clearGlow(modal);
      return;
    }
    var color = sampleImage(img);
    applyGlow(modal, key, color);
  }

  function flushPending() {
    rafId = 0;
    pending.forEach(function (modal) {
      syncModal(modal);
    });
    pending.clear();
  }

  function scheduleModal(modal) {
    if (!modal) return;
    pending.add(modal);
    if (!rafId) {
      rafId = window.requestAnimationFrame(flushPending);
    }
  }

  function collectModals(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches(MODAL_SEL)) {
      scheduleModal(node);
    }
    var nested = node.querySelectorAll ? node.querySelectorAll(MODAL_SEL) : null;
    if (nested && nested.length) {
      for (var i = 0; i < nested.length; i++) {
        scheduleModal(nested[i]);
      }
    }
    var parent = node.closest ? node.closest(MODAL_SEL) : null;
    if (parent) scheduleModal(parent);
  }

  function onImgEvent(ev) {
    var t = ev.target;
    if (!t || t.tagName !== 'IMG' || !t.closest) return;
    var modal = t.closest(MODAL_SEL);
    if (!modal) return;
    if (ev.type === 'error') {
      clearGlow(modal);
      return;
    }
    scheduleModal(modal);
  }

  function start() {
    if (!document.body || typeof MutationObserver === 'undefined') return;
    collectModals(document.body);

    document.addEventListener('load', onImgEvent, true);
    document.addEventListener('error', onImgEvent, true);

    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'childList') {
          for (var j = 0; j < m.addedNodes.length; j++) {
            collectModals(m.addedNodes[j]);
          }
          for (var k = 0; k < m.removedNodes.length; k++) {
            var rm = m.removedNodes[k];
            if (rm.nodeType === 1 && rm.matches && rm.matches(MODAL_SEL)) {
              clearGlow(rm);
            }
          }
          if (m.target && m.target.nodeType === 1) {
            var host = m.target.closest ? m.target.closest(MODAL_SEL) : null;
            if (host) scheduleModal(host);
          }
        } else if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
          var attrModal = m.target.matches && m.target.matches(MODAL_SEL)
            ? m.target
            : (m.target.closest ? m.target.closest(MODAL_SEL) : null);
          if (attrModal) scheduleModal(attrModal);
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'hidden', 'class']
    });
  }

  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  }
})();
