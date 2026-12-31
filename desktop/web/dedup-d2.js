(function () {
  'use strict';
  var D2 = window.DedupD2 = window.DedupD2 || {};

  function lsGet(key) {
    try { return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null; } catch (e) { return null; }
  }
  function lsSet(key, val) {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, val); } catch (e) { }
  }
  function ssGet(key) {
    try { return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null; } catch (e) { return null; }
  }
  function ssSet(key, val) {
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, val); } catch (e) { }
  }
  function ssRemove(key) {
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key); } catch (e) { }
  }
  function parseJson(raw, fallback) {
    if (!raw) return fallback;
    try {
      var v = JSON.parse(raw);
      return (v === null || v === undefined) ? fallback : v;
    } catch (e) { return fallback; }
  }
  function lsJsonGet(key, fallback) { return parseJson(lsGet(key), fallback); }
  function ssJsonGet(key, fallback) { return parseJson(ssGet(key), fallback); }

  function isWebClient() {
    if (typeof document !== 'undefined' && document.body && document.body.classList
        && document.body.classList.contains('mh-web')) return true;
    return typeof window !== 'undefined' && typeof window.MHWEB === 'object' && !!window.MHWEB;
  }

  function bookKeyOf(b, norm, isArch, trustSetView) {
    if (!b) return '';
    try {
      if (typeof window.SETVIEW !== 'undefined' && window.SETVIEW && typeof window.SETVIEW.keyOf === 'function') {
        var sk = window.SETVIEW.keyOf(b);
        if (sk || trustSetView) return trustSetView ? sk : String(sk);
      }
    } catch (e) { }
    if (b.key) return String(b.key);
    var p = b.path || b.folder || '';
    if (!p) return '';
    var np = norm(p);
    return (isArch(b, np) ? 'p:' : 'f:') + np;
  }

  function chapterPayload(list) {
    return (list || []).map(function (c) {
      return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
    });
  }

  function chapterRecord(ch, res, now, autoCloud, parseNo) {
    var rec = {
      title: ch.title || ('第 ' + ch.index + ' 话'),
      no: ch.no != null ? ch.no : (parseNo(ch.title, null) || String(ch.index)),
      zip: res.zip || res.path || '',
      doneAt: now,
    };
    if (autoCloud) rec.cloudQueued = false;
    return rec;
  }

  function instantiateKey(key, meta, instantiate, apiFn) {
    return Promise.all([
      apiFn('/api/online/src?key=' + encodeURIComponent(key)),
      apiFn('/api/online/data?key=' + encodeURIComponent(key)).catch(function () { return { ok: false, data: {} }; }),
    ]).then(function (rs) {
      var r = rs[0];
      if (!r || r.ok === false) throw new Error((r && r.error) || '脚本取不回来');
      return Promise.resolve(instantiate(key, r.js, meta, (rs[1] && rs[1].data) || {}));
    });
  }

  function waitInit(inst) {
    if (!inst || !inst.__initJob) return Promise.resolve(inst);
    var done = function () { return inst; };
    return Promise.race([
      Promise.resolve(inst.__initJob).then(done, done),
      new Promise(function (res) { setTimeout(function () { res(inst); }, 12000); }),
    ]);
  }

  Object.assign(D2, {
    isWebClient: isWebClient,
    bookKeyOf: bookKeyOf,
    lsGet: lsGet,
    lsSet: lsSet,
    lsJsonGet: lsJsonGet,
    lsJsonSet: function (key, val) { lsSet(key, JSON.stringify(val)); },
    ssGet: ssGet,
    ssSet: ssSet,
    ssRemove: ssRemove,
    ssJsonGet: ssJsonGet,
    ssJsonSet: function (key, val) { ssSet(key, JSON.stringify(val)); },
    chapterPayload: chapterPayload,
    chapterRecord: chapterRecord,
    instantiateKey: instantiateKey,
    waitInit: waitInit,
  });
})();
