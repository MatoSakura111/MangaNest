/** 子模块：ass-mkv.js（从 ass-renderer.js 拆分）：MKV 内嵌字幕流式提取（EBML 解析）。 */
window.MHASS_MKV = function (C) {
  'use strict';
  var parseAssOverrideText = C.parseAssOverrideText, parseAss = C.parseAss, parseSrtOrVtt = C.parseSrtOrVtt;
  // ==================== Streaming Matroska (MKV) Embedded Subtitle Extractor ====================
  var MKV_UTF8 = new TextDecoder('utf-8', { fatal: false });

  function readVintId(buf, pos, end) {
    if (pos >= end) return null;
    var b0 = buf[pos];
    if (b0 === 0) return null;
    var len = 1;
    var mask = 0x80;
    while (len <= 4 && !(b0 & mask)) { len += 1; mask >>= 1; }
    if (len > 4 || pos + len > end) return null;
    var id = 0;
    for (var i = 0; i < len; i += 1) id = id * 256 + buf[pos + i];
    return { id: id, len: len };
  }

  function readVintSize(buf, pos, end) {
    if (pos >= end) return null;
    var b0 = buf[pos];
    if (b0 === 0) return null;
    var len = 1;
    var mask = 0x80;
    while (len <= 8 && !(b0 & mask)) { len += 1; mask >>= 1; }
    if (len > 8 || pos + len > end) return null;
    var val = b0 & (mask - 1);
    var allOnes = (val === (mask - 1));
    for (var i = 1; i < len; i += 1) {
      val = val * 256 + buf[pos + i];
      if (buf[pos + i] !== 0xff) allOnes = false;
    }
    return { size: allOnes ? -1 : val, len: len };
  }

  function readUintBE(buf, pos, len) {
    var v = 0;
    for (var i = 0; i < len; i += 1) v = v * 256 + buf[pos + i];
    return v;
  }

  async function sliceU8(file, start, end) {
    var clampedEnd = Math.min(file.size || 0, end);
    if (start >= clampedEnd) return new Uint8Array(0);
    if (file instanceof Uint8Array) return file.subarray(start, clampedEnd);
    var ab = await file.slice(start, clampedEnd).arrayBuffer();
    return new Uint8Array(ab);
  }

  async function decompressZlib(bytes) {
    if (typeof DecompressionStream === 'undefined') return bytes;
    try {
      var ds = new DecompressionStream('deflate');
      var w = ds.writable.getWriter();
      w.write(bytes);
      w.close();
      return new Uint8Array(await new Response(ds.readable).arrayBuffer());
    } catch (e) {
      return bytes;
    }
  }

  function parseTrackEntry(buf, start, end) {
    var pos = start;
    var track = { number: 0, type: 0, codecId: '', name: '', lang: '', codecPrivate: '', compressed: false };
    while (pos < end) {
      var idR = readVintId(buf, pos, end);
      if (!idR) break;
      var szR = readVintSize(buf, pos + idR.len, end);
      if (!szR || szR.size < 0) break;
      var dStart = pos + idR.len + szR.len;
      var dEnd = Math.min(end, dStart + szR.size);
      if (idR.id === 0xD7) track.number = readUintBE(buf, dStart, dEnd - dStart);
      else if (idR.id === 0x83) track.type = readUintBE(buf, dStart, dEnd - dStart);
      else if (idR.id === 0x86) track.codecId = MKV_UTF8.decode(buf.subarray(dStart, dEnd)).replace(/\0+$/, '');
      else if (idR.id === 0x536E) track.name = MKV_UTF8.decode(buf.subarray(dStart, dEnd)).replace(/\0+$/, '');
      else if (idR.id === 0x22B59C || idR.id === 0x22B59D) {
        if (!track.lang) track.lang = MKV_UTF8.decode(buf.subarray(dStart, dEnd)).replace(/\0+$/, '');
      } else if (idR.id === 0x63A2) {
        track.codecPrivate = MKV_UTF8.decode(buf.subarray(dStart, dEnd));
      } else if (idR.id === 0x6D80) {
        // ContentEncodings -> check for zlib compression (algo 0)
        var inner = buf.subarray(dStart, dEnd);
        for (var k = 0; k + 2 < inner.length; k += 1) {
          if (inner[k] === 0x50 && inner[k + 1] === 0x34) { track.compressed = true; break; }
        }
      }
      pos = dEnd;
    }
    return track;
  }

  function buildMkvAssEvent(codecId, rawStr, startSec, endSec) {
    if (endSec <= startSec) endSec = startSec + 2.5;
    if (codecId === 'S_TEXT/ASS' || codecId === 'S_TEXT/SSA') {
      // Matroska ASS block format: ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
      var parts = [];
      var cur = 0;
      for (var c = 0; c < 8; c += 1) {
        var idx = rawStr.indexOf(',', cur);
        if (idx < 0) break;
        parts.push(rawStr.slice(cur, idx).trim());
        cur = idx + 1;
      }
      var text = parts.length === 8 ? rawStr.slice(cur) : rawStr;
      var parsed = parseAssOverrideText(text);
      if (!parsed.lines.length) return null;
      return {
        start: startSec,
        end: endSec,
        layer: Number(parts[1]) || 0,
        style: parts[2] || 'Default',
        lines: parsed.lines,
        overrides: parsed.overrides,
      };
    }
    var lines = String(rawStr || '').replace(/<[^>]+>/g, '').split(/\r?\n/)
      .map(function (l) { return l.trim(); }).filter(Boolean);
    if (!lines.length) return null;
    return { start: startSec, end: endSec, layer: 0, style: 'Default', lines: lines, overrides: {} };
  }

  /**
   * Fast header-only Matroska (MKV) subtitle track discovery.
   * Jumps over EBML top-level elements (such as Attachments/Fonts) in O(1) without reading video data.
   */
  async function parseMkvTracks(file) {
    var totalSize = (file && (file.size || file.byteLength)) || 0;
    if (totalSize < 64) return null;
    var head = await sliceU8(file, 0, Math.min(totalSize, 4096));
    if (head.length < 4 || head[0] !== 0x1A || head[1] !== 0x45 || head[2] !== 0xDF || head[3] !== 0xA3) {
      return null;
    }
    var ebmlSz = readVintSize(head, 4, head.length);
    if (!ebmlSz || ebmlSz.size < 0) return null;
    var segPos = 4 + ebmlSz.len + ebmlSz.size;
    var segHead = await sliceU8(file, segPos, segPos + 32);
    var segId = readVintId(segHead, 0, segHead.length);
    if (!segId || segId.id !== 0x18538067) return null;
    var segSz = readVintSize(segHead, segId.len, segHead.length);
    if (!segSz) return null;
    var pos = segPos + segId.len + segSz.len;
    var segEnd = segSz.size > 0 ? Math.min(totalSize, pos + segSz.size) : totalSize;

    var timeScaleNs = 1000000; // default 1ms
    var tracks = [];
    var firstClusterPos = -1;
    var steps = 0;

    while (pos < segEnd && steps < 64) {
      steps += 1;
      var hdr = await sliceU8(file, pos, pos + 20);
      var idR = readVintId(hdr, 0, hdr.length);
      if (!idR) break;
      var szR = readVintSize(hdr, idR.len, hdr.length);
      if (!szR) break;
      var dataStart = pos + idR.len + szR.len;
      var elemEnd = szR.size >= 0 ? Math.min(segEnd, dataStart + szR.size) : segEnd;

      if (idR.id === 0x1F43B675) {
        firstClusterPos = pos;
        break;
      }
      if (idR.id === 0x1549A966 && szR.size > 0 && szR.size <= 65536) {
        // Info -> TimestampScale (0x2AD7B1)
        var infoBuf = await sliceU8(file, dataStart, elemEnd);
        var ip = 0;
        while (ip < infoBuf.length) {
          var iid = readVintId(infoBuf, ip, infoBuf.length);
          if (!iid) break;
          var isz = readVintSize(infoBuf, ip + iid.len, infoBuf.length);
          if (!isz || isz.size < 0) break;
          var ids = ip + iid.len + isz.len;
          var ide = Math.min(infoBuf.length, ids + isz.size);
          if (iid.id === 0x2AD7B1) timeScaleNs = readUintBE(infoBuf, ids, ide - ids) || 1000000;
          ip = ide;
        }
      } else if (idR.id === 0x1654AE6B && szR.size > 0 && szR.size <= 512 * 1024) {
        // Tracks
        var trBuf = await sliceU8(file, dataStart, elemEnd);
        var tp = 0;
        while (tp < trBuf.length) {
          var tid = readVintId(trBuf, tp, trBuf.length);
          if (!tid) break;
          var tsz = readVintSize(trBuf, tp + tid.len, trBuf.length);
          if (!tsz || tsz.size < 0) break;
          var tds = tp + tid.len + tsz.len;
          var tde = Math.min(trBuf.length, tds + tsz.size);
          if (tid.id === 0xAE) {
            var te = parseTrackEntry(trBuf, tds, tde);
            if (te.number > 0 && /^S_TEXT\/(?:ASS|SSA|UTF8)$/i.test(te.codecId)) {
              var baseParsed = te.codecPrivate
                ? parseAss(te.codecPrivate)
                : parseSrtOrVtt('');
              te.parsed = baseParsed;
              tracks.push(te);
            }
          }
          tp = tde;
        }
      }
      if (szR.size < 0) break;
      pos = elemEnd;
    }

    if (!tracks.length) return null;
    return {
      timeScaleSec: timeScaleNs / 1e9,
      tracks: tracks,
      firstClusterPos: firstClusterPos > 0 ? firstClusterPos : pos,
      segEnd: segEnd,
    };
  }

  /**
   * Single-pass streaming MKV Cluster scanner.
   * Skips video/audio frames in O(1) by EBML element size and progressively emits
   * embedded subtitle cues for all subtitle tracks simultaneously.
   */
  async function streamMkvSubtitles(file, mkvInfo, onBatch, isCanceled) {
    if (!mkvInfo || !mkvInfo.tracks || !mkvInfo.tracks.length) return;
    var trackMap = new Map();
    for (var ti = 0; ti < mkvInfo.tracks.length; ti += 1) {
      trackMap.set(mkvInfo.tracks[ti].number, mkvInfo.tracks[ti]);
    }
    var scale = mkvInfo.timeScaleSec || 0.001;
    var pos = mkvInfo.firstClusterPos;
    var segEnd = mkvInfo.segEnd;
    var lastNotify = pos;
    var addedSinceNotify = 0;

    // 1 MB sliding read cache so walking thousands of frame headers uses ~400 reads instead of ~35,000
    var WIN_SIZE = 1024 * 1024;
    var winStart = 0;
    var winBuf = new Uint8Array(0);
    async function readAt(offset, len) {
      var needEnd = Math.min(segEnd, offset + len);
      if (offset >= needEnd) return new Uint8Array(0);
      if (offset >= winStart && needEnd <= winStart + winBuf.length) {
        return winBuf.subarray(offset - winStart, needEnd - winStart);
      }
      var fetchLen = Math.max(WIN_SIZE, needEnd - offset);
      winStart = offset;
      winBuf = await sliceU8(file, offset, Math.min(segEnd, offset + fetchLen));
      return winBuf.subarray(0, Math.min(winBuf.length, needEnd - offset));
    }

    async function handleBlockData(blockBytes, clusterTs, durationVal) {
      if (blockBytes.length < 4) return;
      var trV = readVintSize(blockBytes, 0, blockBytes.length);
      if (!trV || trV.size < 0) return;
      var track = trackMap.get(trV.size);
      if (!track) return;
      var off = trV.len;
      if (off + 3 > blockBytes.length) return;
      var relTs = (blockBytes[off] << 8) | blockBytes[off + 1];
      if (relTs >= 0x8000) relTs -= 0x10000;
      var payload = blockBytes.subarray(off + 3);
      if (track.compressed) payload = await decompressZlib(payload);
      var str = MKV_UTF8.decode(payload);
      var startSec = (clusterTs + relTs) * scale;
      var endSec = durationVal > 0 ? (startSec + durationVal * scale) : (startSec + 3.0);
      var ev = buildMkvAssEvent(track.codecId, str, startSec, endSec);
      if (ev) {
        track.parsed.events.push(ev);
        addedSinceNotify += 1;
      }
    }

    while (pos < segEnd) {
      if (isCanceled && isCanceled()) return;
      var hdr = await readAt(pos, 20);
      var idR = readVintId(hdr, 0, hdr.length);
      if (!idR) break;
      var szR = readVintSize(hdr, idR.len, hdr.length);
      if (!szR) break;
      var dataStart = pos + idR.len + szR.len;
      var elemEnd = szR.size >= 0 ? Math.min(segEnd, dataStart + szR.size) : segEnd;

      if (idR.id !== 0x1F43B675) {
        if (szR.size < 0) break;
        pos = elemEnd;
        continue;
      }

      // Walk inside Cluster: skip video/audio SimpleBlock payloads without parsing them
      var cPos = dataStart;
      var clusterTs = 0;
      while (cPos < elemEnd) {
        if (isCanceled && isCanceled()) return;
        var ch = await readAt(cPos, 24);
        var cid = readVintId(ch, 0, ch.length);
        if (!cid) break;
        var csz = readVintSize(ch, cid.len, ch.length);
        if (!csz || csz.size < 0) break;
        var cds = cPos + cid.len + csz.len;
        var cde = Math.min(elemEnd, cds + csz.size);

        if (cid.id === 0xE7) {
          var tsBytes = await readAt(cds, cde - cds);
          clusterTs = readUintBE(tsBytes, 0, tsBytes.length);
        } else if (cid.id === 0xA3) {
          var peek = ch.length >= (cid.len + csz.len + 2)
            ? ch.subarray(cid.len + csz.len)
            : await readAt(cds, Math.min(4, cde - cds));
          var trPeek = readVintSize(peek, 0, peek.length);
          if (trPeek && trackMap.has(trPeek.size) && csz.size <= 262144) {
            var sb = await readAt(cds, cde - cds);
            await handleBlockData(sb, clusterTs, 0);
          }
        } else if (cid.id === 0xA0 && csz.size <= 262144) {
          var bgPeek = await readAt(cds, Math.min(16, cde - cds));
          var bgId = readVintId(bgPeek, 0, bgPeek.length);
          var bgSz = bgId ? readVintSize(bgPeek, bgId.len, bgPeek.length) : null;
          var maybeSub = true;
          if (bgId && bgId.id === 0xA1 && bgSz) {
            var trP = readVintSize(bgPeek, bgId.len + bgSz.len, bgPeek.length);
            if (trP && !trackMap.has(trP.size)) maybeSub = false;
          }
          if (maybeSub) {
            var bg = await readAt(cds, cde - cds);
            var bp = 0;
            var blk = null;
            var dur = 0;
            while (bp < bg.length) {
              var bid = readVintId(bg, bp, bg.length);
              if (!bid) break;
              var bsz = readVintSize(bg, bp + bid.len, bg.length);
              if (!bsz || bsz.size < 0) break;
              var bds = bp + bid.len + bsz.len;
              var bde = Math.min(bg.length, bds + bsz.size);
              if (bid.id === 0xA1) blk = bg.subarray(bds, bde);
              else if (bid.id === 0x9B) dur = readUintBE(bg, bds, bde - bds);
              bp = bde;
            }
            if (blk) await handleBlockData(blk, clusterTs, dur);
          }
        } else if (cid.id === 0x1F43B675) {
          elemEnd = cPos;
          break;
        }
        cPos = cde;
      }

      pos = elemEnd;
      if (addedSinceNotify > 0 && (pos - lastNotify >= 16 * 1024 * 1024 || addedSinceNotify >= 40)) {
        for (var k = 0; k < mkvInfo.tracks.length; k += 1) {
          mkvInfo.tracks[k].parsed.events.sort(function (a, b) { return a.start - b.start || a.layer - b.layer; });
        }
        lastNotify = pos;
        addedSinceNotify = 0;
        if (onBatch) onBatch();
        await new Promise(function (r) { setTimeout(r, 0); });
      }
    }

    for (var m = 0; m < mkvInfo.tracks.length; m += 1) {
      mkvInfo.tracks[m].parsed.events.sort(function (a, b) { return a.start - b.start || a.layer - b.layer; });
    }
    if (onBatch) onBatch();
  }
  return { MKV_UTF8: MKV_UTF8, readVintId: readVintId, readVintSize: readVintSize, readUintBE: readUintBE, sliceU8: sliceU8, decompressZlib: decompressZlib, parseTrackEntry: parseTrackEntry, buildMkvAssEvent: buildMkvAssEvent, parseMkvTracks: parseMkvTracks, streamMkvSubtitles: streamMkvSubtitles };
};
