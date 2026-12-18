/* MangaNest 弹幕解析与文本工具（danmaku.js 子模块；桌面端与纯网页版共用真源）。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MHDanmakuNet = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function decodeXmlEntities(str) {
    return String(str || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n) || 32); })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCharCode(parseInt(h, 16) || 32); })
      .replace(/&amp;/g, '&');
  }

  function colorCss(c) {
    var n = Number(c);
    if (!isFinite(n) || n < 0 || n > 0xFFFFFF) return '#ffffff';
    return '#' + Math.floor(n).toString(16).padStart(6, '0');
  }

  function parseHexColor(s) {
    var m = String(s || '').trim().match(/^#?([0-9a-fA-F]{6})$/);
    return m ? parseInt(m[1], 16) : 0xFFFFFF;
  }

  /** 解析本地或远端弹幕文本（兼容 Bilibili XML / DanDanPlay JSON / 巴哈姆特 JSON / 统一紧凑数组）。 */
  function parseDanmakuText(raw) {
    var text = String(raw || '').trim();
    if (!text) return [];
    var out = [];
    if (text.charAt(0) === '<') {
      var re = /<d\s+[^>]*p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
      var m;
      while ((m = re.exec(text)) !== null) {
        var parts = m[1].split(',');
        var t = parseFloat(parts[0]);
        var mode = parseInt(parts[1], 10) || 1;
        var color = parseInt(parts[3], 10);
        var body = decodeXmlEntities(m[2]).replace(/[\r\n]+/g, ' ').trim();
        if (!isFinite(t) || t < 0 || !body) continue;
        if (mode !== 4 && mode !== 5) mode = 1;
        out.push([Math.round(t * 100) / 100, mode, isFinite(color) ? color : 0xFFFFFF, body]);
      }
      return sortAndDedupe(out);
    }
    try {
      var j = JSON.parse(text);
      if (Array.isArray(j)) {
        for (var i = 0; i < j.length; i += 1) {
          var row = j[i];
          if (Array.isArray(row) && row.length >= 4) {
            var rt = Number(row[0]);
            var rm = Number(row[1]) || 1;
            var rc = Number(row[2]);
            var rtxt = String(row[3] || '').trim();
            if (isFinite(rt) && rt >= 0 && rtxt) {
              out.push([rt, (rm === 4 || rm === 5) ? rm : 1, isFinite(rc) ? rc : 0xFFFFFF, rtxt]);
            }
          }
        }
        return sortAndDedupe(out);
      }
      if (j && Array.isArray(j.comments)) {
        for (var k = 0; k < j.comments.length; k += 1) {
          var it = j.comments[k];
          if (!it || !it.p || !it.m) continue;
          var ps = String(it.p).split(',');
          var dt = parseFloat(ps[0]);
          var dm = parseInt(ps[1], 10) || 1;
          var dc = parseInt(ps[2], 10);
          var dtxt = String(it.m).replace(/[\r\n]+/g, ' ').trim();
          if (isFinite(dt) && dt >= 0 && dtxt) {
            out.push([Math.round(dt * 100) / 100, (dm === 4 || dm === 5) ? dm : 1, isFinite(dc) ? dc : 0xFFFFFF, dtxt]);
          }
        }
        return sortAndDedupe(out);
      }
      var bah = j && ((j.data && j.data.danmu) || j.danmu);
      if (Array.isArray(bah)) {
        for (var b = 0; b < bah.length; b += 1) {
          var bm = bah[b];
          if (!bm || !bm.text) continue;
          var bt = (Number(bm.time) || 0) / 10;
          var bpos = Number(bm.position) || 0;
          var bmode = bpos === 1 ? 5 : (bpos === 2 ? 4 : 1);
          var btxt = String(bm.text).replace(/[\r\n]+/g, ' ').trim();
          if (isFinite(bt) && bt >= 0 && btxt) {
            out.push([Math.round(bt * 100) / 100, bmode, parseHexColor(bm.color), btxt]);
          }
        }
        return sortAndDedupe(out);
      }
    } catch (e) { }
    return [];
  }

  function sortAndDedupe(items) {
    items.sort(function (a, b) { return a[0] - b[0]; });
    var res = [];
    var seen = new Map();
    for (var i = 0; i < items.length; i += 1) {
      var it = items[i];
      var key = it[3].toLowerCase().replace(/\s+/g, '');
      var prev = seen.get(key);
      if (prev !== undefined && it[0] - prev < 2.2) continue;
      seen.set(key, it[0]);
      res.push(it);
      if (res.length >= 6000) break;
    }
    return res;
  }

  function lowerBound(items, t) {
    var lo = 0, hi = items.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (items[mid][0] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  return {
    decodeXmlEntities: decodeXmlEntities, colorCss: colorCss, parseHexColor: parseHexColor,
    parseDanmakuText: parseDanmakuText, sortAndDedupe: sortAndDedupe, lowerBound: lowerBound
  };
});
