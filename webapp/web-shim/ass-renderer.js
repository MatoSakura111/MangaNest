/**
 * Pure-JS ASS / SSA / SRT / WebVTT subtitle parser & Canvas overlay renderer.
 * Zero external WASM dependencies; aligns cleanly with video aspect ratio and DPR.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});

  function parseTimestampToSec(raw) {
    var s = String(raw || '').trim().replace(',', '.');
    var m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
    if (!m) return 0;
    var h = Number(m[1] || 0);
    var min = Number(m[2] || 0);
    var sec = Number(m[3] || 0);
    var frac = Number('0.' + (m[4] || '0'));
    return h * 3600 + min * 60 + sec + frac;
  }

  function assColorToRgba(raw, fallback) {
    fallback = fallback || 'rgba(255,255,255,1)';
    var s = String(raw || '').trim().toUpperCase().replace(/^&H/, '').replace(/&$/, '');
    if (!/^[0-9A-F]{6,8}$/.test(s)) return fallback;
    var padded = s.length === 6 ? ('00' + s) : s.padStart(8, '0');
    var aByte = parseInt(padded.slice(0, 2), 16);
    var b = parseInt(padded.slice(2, 4), 16);
    var g = parseInt(padded.slice(4, 6), 16);
    var r = parseInt(padded.slice(6, 8), 16);
    var alpha = Math.max(0, Math.min(1, 1 - aByte / 255));
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha.toFixed(3) + ')';
  }

  function parseAssOverrideText(rawText) {
    var overrides = {};
    var working = String(rawText || '');
    if (/\\p[1-9]\b/.test(working)) return { lines: [], overrides: overrides };

    working = working.replace(/\{([^}]*)\}/g, function (_, block) {
      var an = block.match(/\\an([1-9])/);
      if (an) overrides.alignment = Number(an[1]);
      var pos = block.match(/\\pos\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/);
      if (pos) overrides.pos = [Number(pos[1]), Number(pos[2])];
      var fad = block.match(/\\fad\(\s*(\d+)\s*,\s*(\d+)\s*\)/);
      if (fad) overrides.fad = [Number(fad[1]) / 1000, Number(fad[2]) / 1000];
      var fs = block.match(/\\fs([\d.]+)/);
      if (fs) overrides.fontSize = Number(fs[1]);
      var color = block.match(/\\(?:1)?c(&H[0-9A-Fa-f]{6,8}&?)/);
      if (color) overrides.primaryColor = assColorToRgba(color[1]);
      return '';
    });

    working = working.replace(/\\h/g, ' ').replace(/\\n/gi, '\n').trim();
    var lines = working.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    return { lines: lines, overrides: overrides };
  }

  function parseAss(text) {
    var lines = text.split(/\r?\n/);
    var info = { playResX: 1920, playResY: 1080 };
    var styles = {
      Default: {
        fontName: 'sans-serif', fontSize: 54,
        primaryColor: 'rgba(255,255,255,1)', outlineColor: 'rgba(0,0,0,0.9)',
        outline: 3, shadow: 1.5, bold: false, italic: false,
        alignment: 2, marginL: 40, marginR: 40, marginV: 44,
      },
    };
    var events = [];
    var section = '';
    var styleFields = [];
    var eventFields = [];

    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line || line.startsWith(';')) continue;
      if (line.startsWith('[') && line.endsWith(']')) {
        section = line.slice(1, -1).toLowerCase();
        continue;
      }
      if (section === 'script info') {
        var m = line.match(/^([^:]+):\s*(.*)$/);
        if (m) {
          var k = m[1].trim().toLowerCase();
          var v = m[2].trim();
          if (k === 'playresx') info.playResX = Math.max(320, Number(v) || 1920);
          if (k === 'playresy') info.playResY = Math.max(240, Number(v) || 1080);
        }
        continue;
      }
      if (section === 'v4+ styles' || section === 'v4 styles') {
        if (line.startsWith('Format:')) {
          styleFields = line.slice(7).split(',').map(function (f) { return f.trim().toLowerCase(); });
        } else if (line.startsWith('Style:') && styleFields.length) {
          var parts = line.slice(6).split(',').map(function (p) { return p.trim(); });
          var rec = {};
          for (var j = 0; j < styleFields.length; j += 1) rec[styleFields[j]] = parts[j] || '';
          var name = rec.name || 'Default';
          styles[name] = {
            fontName: rec.fontname || 'sans-serif',
            fontSize: Number(rec.fontsize) || 54,
            primaryColor: assColorToRgba(rec.primarycolour, 'rgba(255,255,255,1)'),
            outlineColor: assColorToRgba(rec.outlinecolour, 'rgba(0,0,0,0.9)'),
            outline: Number(rec.outline) || 2.5,
            shadow: Number(rec.shadow) || 1,
            bold: Number(rec.bold) !== 0,
            italic: Number(rec.italic) !== 0,
            alignment: Number(rec.alignment) || 2,
            marginL: Number(rec.marginl) || 40,
            marginR: Number(rec.marginr) || 40,
            marginV: Number(rec.marginv) || 40,
          };
        }
        continue;
      }
      if (section === 'events') {
        if (line.startsWith('Format:')) {
          eventFields = line.slice(7).split(',').map(function (f) { return f.trim().toLowerCase(); });
        } else if (line.startsWith('Dialogue:') && eventFields.length) {
          var body = line.slice(9).trimStart();
          var eparts = [];
          var cursor = 0;
          for (var f = 0; f < eventFields.length - 1; f += 1) {
            var comma = body.indexOf(',', cursor);
            if (comma < 0) break;
            eparts.push(body.slice(cursor, comma).trim());
            cursor = comma + 1;
          }
          eparts.push(body.slice(cursor));
          var erec = {};
          for (var x = 0; x < eventFields.length; x += 1) erec[eventFields[x]] = eparts[x] || '';
          var start = parseTimestampToSec(erec.start);
          var end = parseTimestampToSec(erec.end);
          if (end <= start) continue;
          var parsedText = parseAssOverrideText(erec.text || '');
          if (!parsedText.lines.length) continue;
          events.push({
            start: start, end: end,
            layer: Number(erec.layer) || 0,
            style: erec.style || 'Default',
            lines: parsedText.lines,
            overrides: parsedText.overrides,
          });
        }
      }
    }

    events.sort(function (a, b) { return a.start - b.start || a.layer - b.layer; });
    return { format: 'ass', info: info, styles: styles, events: events };
  }

  function parseSrtOrVtt(text) {
    var blocks = text.replace(/^WEBVTT[^\n]*\n+/i, '').split(/\r?\n\s*\r?\n/);
    var events = [];
    for (var i = 0; i < blocks.length; i += 1) {
      var rawLines = blocks[i].split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      if (rawLines.length < 2) continue;
      var timeIdx = -1;
      for (var k = 0; k < rawLines.length; k += 1) {
        if (rawLines[k].indexOf('-->') >= 0) { timeIdx = k; break; }
      }
      if (timeIdx < 0) continue;
      var segs = rawLines[timeIdx].split('-->');
      var start = parseTimestampToSec(segs[0]);
      var end = parseTimestampToSec((segs[1] || '').trim().split(/\s+/)[0]);
      if (end <= start) continue;
      var content = rawLines.slice(timeIdx + 1)
        .map(function (l) { return l.replace(/<[^>]+>/g, '').trim(); })
        .filter(Boolean);
      if (!content.length) continue;
      events.push({ start: start, end: end, layer: 0, style: 'Default', lines: content, overrides: {} });
    }
    events.sort(function (a, b) { return a.start - b.start; });
    return {
      format: 'srt',
      info: { playResX: 1920, playResY: 1080 },
      styles: {
        Default: {
          fontName: 'sans-serif', fontSize: 52,
          primaryColor: 'rgba(255,255,255,1)', outlineColor: 'rgba(0,0,0,0.92)',
          outline: 3.5, shadow: 1.5, bold: false, italic: false,
          alignment: 2, marginL: 48, marginR: 48, marginV: 56,
        },
      },
      events: events,
    };
  }

  function parseSubtitleText(text, fileName) {
    var clean = String(text || '').replace(/^\uFEFF/, '');
    var lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.ass') || lower.endsWith('.ssa') || /^\[Script Info\]/im.test(clean)) {
      return parseAss(clean);
    }
    return parseSrtOrVtt(clean);
  }

  function AssCanvasRenderer(videoEl, canvasEl) {
    this.video = videoEl;
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.track = null;
    this.rafId = 0;
    this.offsetSec = 0;
    this.scaleFactor = 1;
    this.posPercent = 100;
    this.visible = true;
    this.lastRenderKey = '';
    var self = this;
    this.ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(function () { self.resize(); })
      : null;
    if (this.ro) this.ro.observe(videoEl);
    if (videoEl && typeof videoEl.addEventListener === 'function') {
      videoEl.addEventListener('play', function () { if (self.track) self.startLoop(); });
      videoEl.addEventListener('playing', function () { if (self.track) self.startLoop(); });
      videoEl.addEventListener('pause', function () { self.stopLoop(); self.renderFrame(true); });
      videoEl.addEventListener('ended', function () { self.stopLoop(); self.renderFrame(true); });
      videoEl.addEventListener('seeked', function () { self.renderFrame(true); });
    }
    this.resize();
  }

  AssCanvasRenderer.prototype.setTrack = function (parsedTrack) {
    this.track = parsedTrack || null;
    this.lastRenderKey = '';
    this.renderFrame(true);
    if (this.track) this.startLoop();
    else this.stopLoop();
  };

  AssCanvasRenderer.prototype.setOffset = function (seconds) {
    this.offsetSec = Number(seconds) || 0;
    this.lastRenderKey = '';
    this.renderFrame(true);
  };

  AssCanvasRenderer.prototype.setScale = function (scale) {
    var sc = Number(scale);
    this.scaleFactor = (isFinite(sc) && sc > 0) ? Math.max(0.5, Math.min(2.0, sc)) : 1;
    this.lastRenderKey = '';
    this.renderFrame(true);
  };

  AssCanvasRenderer.prototype.setPos = function (posPct) {
    var p = Number(posPct);
    this.posPercent = isFinite(p) ? Math.max(60, Math.min(100, Math.round(p))) : 100;
    this.lastRenderKey = '';
    this.renderFrame(true);
  };

  AssCanvasRenderer.prototype.setVisible = function (flag) {
    this.visible = Boolean(flag);
    this.lastRenderKey = '';
    this.renderFrame(true);
  };

  AssCanvasRenderer.prototype.resize = function () {
    var rect = this.video.getBoundingClientRect();
    var dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    var w = Math.max(1, Math.round(rect.width * dpr));
    var h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.lastRenderKey = '';
      this.renderFrame(true);
    }
  };

  AssCanvasRenderer.prototype.startLoop = function () {
    if (this.rafId || this.vfcId) return;
    if (this.video && (this.video.paused || this.video.ended)) return;
    var self = this;
    if (this.video && typeof this.video.requestVideoFrameCallback === 'function') {
      var onFrame = function () {
        self.vfcId = 0;
        self.renderFrame(false);
        if (self.track && self.video && !self.video.paused && !self.video.ended) {
          self.vfcId = self.video.requestVideoFrameCallback(onFrame);
        }
      };
      this.vfcId = this.video.requestVideoFrameCallback(onFrame);
      return;
    }
    function tick() {
      self.rafId = 0;
      self.renderFrame(false);
      if (self.track && self.video && !self.video.paused && !self.video.ended) {
        self.rafId = requestAnimationFrame(tick);
      }
    }
    this.rafId = requestAnimationFrame(tick);
  };

  AssCanvasRenderer.prototype.stopLoop = function () {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.vfcId && this.video && typeof this.video.cancelVideoFrameCallback === 'function') {
      try { this.video.cancelVideoFrameCallback(this.vfcId); } catch (e) { }
      this.vfcId = 0;
    }
  };

  AssCanvasRenderer.prototype.renderFrame = function (force) {
    var ctx = this.ctx;
    var w = this.canvas.width;
    var h = this.canvas.height;
    if (!this.track || !this.visible) {
      if (this.lastRenderKey !== 'empty' || force) {
        ctx.clearRect(0, 0, w, h);
        this.lastRenderKey = 'empty';
      }
      return;
    }
    var t = (this.video.currentTime || 0) + this.offsetSec;
    var evs = this.track.events;
    var lo = 0, hi = evs.length - 1, firstIdx = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (evs[mid].end < t - 10) {
        firstIdx = mid + 1;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    var active = [];
    for (var i = Math.max(0, firstIdx - 8); i < evs.length; i += 1) {
      var ev = evs[i];
      if (ev.start <= t && t <= ev.end) active.push(ev);
      else if (ev.start > t) break;
    }
    var key = active.length
      ? active.map(function (e) { return e.start + '-' + e.end + '-' + (e.overrides.fad ? Math.round(t * 20) : 0); }).join('|')
      : 'none';
    if (!force && key === this.lastRenderKey) return;
    this.lastRenderKey = key;

    ctx.clearRect(0, 0, w, h);
    if (!active.length) return;

    var vw = this.video.videoWidth || this.track.info.playResX || 1920;
    var vh = this.video.videoHeight || this.track.info.playResY || 1080;
    var videoAspect = vw / vh;
    var boxAspect = w / h;
    var drawW = w, drawH = h, ox = 0, oy = 0;
    if (boxAspect > videoAspect) {
      drawW = h * videoAspect;
      ox = (w - drawW) / 2;
    } else {
      drawH = w / videoAspect;
      oy = (h - drawH) / 2;
    }

    var sx = drawW / (this.track.info.playResX || 1920);
    var sy = drawH / (this.track.info.playResY || 1080);
    var placedBottom = new Map();
    var placedTop = new Map();

    // Sort bottom/top non-pos items by marginV ascending so smaller marginV (closer to edge) claims space first
    var items = active.map(function (item, idx) {
      var baseStyle = this.track.styles[item.style] || this.track.styles.Default;
      var st = Object.assign({}, baseStyle, item.overrides);
      return { item: item, st: st, idx: idx };
    }, this);
    items.sort(function (a, b) {
      var va = Math.floor(((a.st.alignment || 2) - 1) / 3);
      var vb = Math.floor(((b.st.alignment || 2) - 1) / 3);
      if (va === vb && (va === 0 || va === 2) && !a.st.pos && !b.st.pos) {
        var mvDiff = (Number(a.st.marginV) || 0) - (Number(b.st.marginV) || 0);
        if (mvDiff !== 0) return mvDiff;
      }
      return a.idx - b.idx;
    });

    function resolveNonOverlappingY(boxes, idealTop, blockH, gap, moveUp) {
      var top = idealTop;
      var changed = true;
      var guard = 0;
      while (changed && guard < 16) {
        changed = false;
        guard += 1;
        var bot = top + blockH;
        for (var bi = 0; bi < boxes.length; bi += 1) {
          var b = boxes[bi];
          if (top < b.bot + gap && bot > b.top - gap) {
            top = moveUp ? (b.top - gap - blockH) : (b.bot + gap);
            changed = true;
            break;
          }
        }
      }
      boxes.push({ top: top, bot: top + blockH });
      return top;
    }

    for (var a = 0; a < items.length; a += 1) {
      var item = items[a].item;
      var st = items[a].st;
      var fontSize = Math.max(12, Math.round(st.fontSize * sy * (this.scaleFactor || 1)));
      var lineHeight = fontSize * 1.2;
      var weight = st.bold ? '700' : '500';
      var italic = st.italic ? 'italic ' : '';

      ctx.save();
      if (st.fad) {
        var fadeIn = st.fad[0], fadeOut = st.fad[1];
        var alpha = 1;
        if (fadeIn > 0 && t - item.start < fadeIn) alpha = Math.min(alpha, (t - item.start) / fadeIn);
        if (fadeOut > 0 && item.end - t < fadeOut) alpha = Math.min(alpha, (item.end - t) / fadeOut);
        ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      }
      ctx.font = italic + weight + ' ' + fontSize + 'px "' + st.fontName + '", "Noto Sans SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = st.primaryColor;
      ctx.strokeStyle = st.outlineColor;
      ctx.lineWidth = Math.max(1.5, st.outline * sy * 1.8);
      ctx.lineJoin = 'round';
      ctx.textBaseline = 'middle';

      var align = st.alignment || 2;
      var hCol = (align - 1) % 3;
      var vRow = Math.floor((align - 1) / 3);
      ctx.textAlign = hCol === 0 ? 'left' : (hCol === 2 ? 'right' : 'center');

      var x, yStart;
      if (st.pos) {
        x = ox + st.pos[0] * sx;
        yStart = oy + st.pos[1] * sy;
      } else {
        x = hCol === 0 ? (ox + st.marginL * sx)
          : (hCol === 2 ? (ox + drawW - st.marginR * sx) : (ox + drawW / 2));
        var blockH = item.lines.length * lineHeight;
        var gap = Math.max(4, Math.round(4 * sy));
        if (vRow === 0) {
          if (!placedBottom.has(hCol)) placedBottom.set(hCol, []);
          var posLift = ((100 - (this.posPercent || 100)) / 100) * drawH;
          var idealTopB = oy + drawH - posLift - st.marginV * sy - blockH;
          var resolvedTopB = resolveNonOverlappingY(placedBottom.get(hCol), idealTopB, blockH, gap, true);
          yStart = resolvedTopB + lineHeight / 2;
        } else if (vRow === 2) {
          if (!placedTop.has(hCol)) placedTop.set(hCol, []);
          var idealTopT = oy + st.marginV * sy;
          var resolvedTopT = resolveNonOverlappingY(placedTop.get(hCol), idealTopT, blockH, gap, false);
          yStart = resolvedTopT + lineHeight / 2;
        } else {
          yStart = oy + (drawH - blockH) / 2 + lineHeight / 2;
        }
      }

      for (var l = 0; l < item.lines.length; l += 1) {
        var y = yStart + l * lineHeight;
        ctx.strokeText(item.lines[l], x, y);
        ctx.fillText(item.lines[l], x, y);
      }
      ctx.restore();
    }
  };

  AssCanvasRenderer.prototype.destroy = function () {
    this.stopLoop();
    if (this.ro) this.ro.disconnect();
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  };

  /* MKV 内嵌字幕流式提取（EBML 解析） 已拆到 ass-mkv.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, parseTimestampToSec: parseTimestampToSec, assColorToRgba: assColorToRgba,
      parseAssOverrideText: parseAssOverrideText, parseAss: parseAss, parseSrtOrVtt: parseSrtOrVtt,
      parseSubtitleText: parseSubtitleText, AssCanvasRenderer: AssCanvasRenderer };
  Object.assign(C, window.MHASS_MKV(C));
  var parseMkvTracks = C.parseMkvTracks, streamMkvSubtitles = C.streamMkvSubtitles;


  MHWEB.ass = {
    parseTimestampToSec: parseTimestampToSec,
    assColorToRgba: assColorToRgba,
    parseSubtitleText: parseSubtitleText,
    parseAss: parseAss,
    parseSrtOrVtt: parseSrtOrVtt,
    parseMkvTracks: parseMkvTracks,
    streamMkvSubtitles: streamMkvSubtitles,
    AssCanvasRenderer: AssCanvasRenderer,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
