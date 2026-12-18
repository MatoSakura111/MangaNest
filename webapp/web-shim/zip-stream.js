/**
 * Streaming, zero-dependency ZIP / CBZ reader for MangaNest Web.
 *
 * Anti-lag contract:
 *   - Never extracts an entire archive into memory.
 *   - Reads only tail EOCD + Central Directory via Blob.slice() to index pages in milliseconds.
 *   - Extracts a single page on demand using native DecompressionStream('deflate-raw').
 *   - Supports Store (0), Deflate (8), ZIP64, UTF-8/GBK filenames, and Rust-compatible chapter splitting.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var naturalCompare = (MHWEB.util && MHWEB.util.naturalCompare)
    || function (a, b) { return String(a).localeCompare(String(b), undefined, { numeric: true }); };
  var guessMime = (MHWEB.util && MHWEB.util.guessMime) || function () { return 'application/octet-stream'; };

  var SIG_EOCD = 0x06054b50;
  var SIG_CDFH = 0x02014b50;
  var SIG_LFH = 0x04034b50;
  var SIG_ZIP64_LOCATOR = 0x07064b50;
  var SIG_ZIP64_EOCD = 0x06064b50;

  var UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
  var UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
  var gbkDecoder = null;
  try { gbkDecoder = new TextDecoder('gbk', { fatal: false }); } catch (e) { gbkDecoder = null; }

  function decodeEntryName(bytes, isUtf8) {
    if (isUtf8) return UTF8_DECODER.decode(bytes);
    try {
      return UTF8_STRICT_DECODER.decode(bytes);
    } catch (e) {
      if (gbkDecoder) return gbkDecoder.decode(bytes);
      return UTF8_DECODER.decode(bytes);
    }
  }

  function readUint64(view, offset) {
    var lo = view.getUint32(offset, true);
    var hi = view.getUint32(offset + 4, true);
    return hi * 4294967296 + lo;
  }

  async function readSlice(source, start, end) {
    if (source instanceof Uint8Array) return source.subarray(start, end);
    if (source instanceof ArrayBuffer) return new Uint8Array(source, start, end - start);
    if (source && typeof source.slice === 'function') {
      var chunk = await source.slice(start, end);
      if (chunk instanceof Uint8Array) return chunk;
      if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
      if (chunk && typeof chunk.arrayBuffer === 'function') {
        var buf = await chunk.arrayBuffer();
        return new Uint8Array(buf);
      }
    }
    throw new Error('Unsupported ZIP source');
  }

  function sourceSize(source) {
    if (source instanceof Uint8Array) return source.byteLength;
    if (source instanceof ArrayBuffer) return source.byteLength;
    return Number(source && source.size) || 0;
  }

  async function inflateRaw(compressedBytes) {
    if (typeof DecompressionStream !== 'undefined') {
      var ds = new DecompressionStream('deflate-raw');
      var writer = ds.writable.getWriter();
      writer.write(compressedBytes).catch(function () { });
      writer.close().catch(function () { });
      var out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    }
    throw new Error('Browser does not support DecompressionStream(deflate-raw)');
  }

  var IMG_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp)$/i;
  var VOL_RE = /(第\s*\d+[^\s/]{0,4}[話话章集回卷]|ch(?:apter)?\s*\.?\s*\d+|ep(?:isode)?\s*\.?\s*\d+)/i;

  function isImageName(name) {
    var base = String(name || '').split('/').pop() || '';
    if (!base || base.startsWith('.') || base.startsWith('__MACOSX')) return false;
    if (String(name || '').indexOf('__MACOSX/') >= 0) return false;
    return IMG_RE.test(base);
  }

  function volLabel(name) {
    var m = String(name || '').match(VOL_RE);
    if (m && m[1]) return m[1].replace(/\s+/g, '');
    var n = String(name || '').match(/^[([]?(\d{1,3})[)\]]?[_\-\s.、]*/);
    if (n && n[1]) return String(Number(n[1])).padStart(2, '0');
    return String(name || '');
  }

  /**
   * Mirrors desktop Rust `mh_core::library::split_parts`:
   * splits multi-chapter ZIP archives into `[{ label, rawDir, from, to }]` when >= 2 subdirs exist.
   */
  function splitParts(entryNames) {
    if (!entryNames || !entryNames.length) return [];
    var segs = entryNames.map(function (e) {
      return String(e || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/');
    });
    if (segs.some(function (s) { return s.length < 2; })) return [];

    var depth = 0;
    while (depth <= 3) {
      var tops = Object.create(null);
      var topCount = 0;
      for (var i = 0; i < segs.length; i += 1) {
        if (segs[i].length <= depth + 1) return [];
        var k = segs[i][depth];
        if (!tops[k]) { tops[k] = 1; topCount += 1; }
      }
      if (topCount !== 1) break;
      depth += 1;
    }

    var groups = [];
    var curKey = null;
    var curStart = 0;
    for (var j = 0; j < segs.length; j += 1) {
      var dir = segs[j][depth];
      if (dir !== curKey) {
        if (curKey !== null) groups.push({ rawDir: curKey, label: volLabel(curKey), from: curStart, to: j });
        curKey = dir;
        curStart = j;
      }
    }
    if (curKey !== null) groups.push({ rawDir: curKey, label: volLabel(curKey), from: curStart, to: segs.length });
    return groups.length >= 2 ? groups : [];
  }

  function ZipStreamReader(source, entries) {
    this.source = source;
    this.entries = entries;
  }

  ZipStreamReader.open = async function (source) {
    var totalSize = sourceSize(source);
    if (totalSize < 22) throw new Error('Invalid ZIP/CBZ file (too small)');

    var tailLen = Math.min(totalSize, 65557);
    var tailStart = totalSize - tailLen;
    var tail = await readSlice(source, tailStart, totalSize);
    var view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

    var eocdRel = -1;
    for (var i = tail.byteLength - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === SIG_EOCD) {
        var commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen === tail.byteLength) {
          eocdRel = i;
          break;
        }
      }
    }
    if (eocdRel < 0) throw new Error('ZIP End-of-Central-Directory record not found');

    var cdSize = view.getUint32(eocdRel + 12, true);
    var cdOffset = view.getUint32(eocdRel + 16, true);
    var entryCount = view.getUint16(eocdRel + 10, true);

    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || entryCount === 0xffff) {
      var locRel = eocdRel - 20;
      if (locRel >= 0 && view.getUint32(locRel, true) === SIG_ZIP64_LOCATOR) {
        var z64Offset = readUint64(view, locRel + 8);
        var z64Bytes = await readSlice(source, z64Offset, Math.min(totalSize, z64Offset + 56));
        var z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
        if (z64View.getUint32(0, true) === SIG_ZIP64_EOCD) {
          entryCount = readUint64(z64View, 32);
          cdSize = readUint64(z64View, 40);
          cdOffset = readUint64(z64View, 48);
        }
      }
    }

    if (cdOffset + cdSize > totalSize) throw new Error('ZIP Central Directory exceeds file bounds');

    var cdBytes = await readSlice(source, cdOffset, cdOffset + cdSize);
    var cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

    var entries = [];
    var ptr = 0;
    while (ptr + 46 <= cdBytes.byteLength && entries.length < entryCount) {
      if (cdView.getUint32(ptr, true) !== SIG_CDFH) break;
      var flags = cdView.getUint16(ptr + 8, true);
      var method = cdView.getUint16(ptr + 10, true);
      var compSize = cdView.getUint32(ptr + 20, true);
      var uncompSize = cdView.getUint32(ptr + 24, true);
      var nameLen = cdView.getUint16(ptr + 28, true);
      var extraLen = cdView.getUint16(ptr + 30, true);
      var cmtLen = cdView.getUint16(ptr + 32, true);
      var localOffset = cdView.getUint32(ptr + 42, true);

      var nameBytes = cdBytes.subarray(ptr + 46, ptr + 46 + nameLen);
      var name = decodeEntryName(nameBytes, (flags & 0x0800) !== 0);

      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
        var extraStart = ptr + 46 + nameLen;
        var extraEnd = extraStart + extraLen;
        var ep = extraStart;
        while (ep + 4 <= extraEnd) {
          var headerId = cdView.getUint16(ep, true);
          var dataSize = cdView.getUint16(ep + 2, true);
          ep += 4;
          if (headerId === 0x0001) {
            var p = ep;
            if (uncompSize === 0xffffffff && p + 8 <= ep + dataSize) { uncompSize = readUint64(cdView, p); p += 8; }
            if (compSize === 0xffffffff && p + 8 <= ep + dataSize) { compSize = readUint64(cdView, p); p += 8; }
            if (localOffset === 0xffffffff && p + 8 <= ep + dataSize) { localOffset = readUint64(cdView, p); }
            break;
          }
          ep += dataSize;
        }
      }

      if (!name.endsWith('/')) {
        entries.push({
          name: name,
          method: method,
          compSize: compSize,
          uncompSize: uncompSize,
          localOffset: localOffset,
          encrypted: (flags & 0x0001) !== 0,
        });
      }
      ptr += 46 + nameLen + extraLen + cmtLen;
    }

    entries.sort(function (a, b) { return naturalCompare(a.name, b.name); });
    return new ZipStreamReader(source, entries);
  };

  ZipStreamReader.prototype.listImages = function () {
    return this.entries.filter(function (e) { return isImageName(e.name); });
  };

  ZipStreamReader.prototype.extractBytes = async function (entry) {
    if (entry.encrypted) throw new Error('Encrypted ZIP entry not supported: ' + entry.name);
    var header = await readSlice(this.source, entry.localOffset, entry.localOffset + 30);
    var hv = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (hv.getUint32(0, true) !== SIG_LFH) throw new Error('Corrupt ZIP local header: ' + entry.name);
    var nameLen = hv.getUint16(26, true);
    var extraLen = hv.getUint16(28, true);
    var dataStart = entry.localOffset + 30 + nameLen + extraLen;
    var raw = await readSlice(this.source, dataStart, dataStart + entry.compSize);

    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateRaw(raw);
    throw new Error('Unsupported ZIP compression method ' + entry.method);
  };

  ZipStreamReader.prototype.extractBlob = async function (entry) {
    var bytes = await this.extractBytes(entry);
    return new Blob([bytes], { type: guessMime(entry.name) });
  };

  MHWEB.ZipStreamReader = ZipStreamReader;
  MHWEB.zipSplitParts = splitParts;
  MHWEB.isImageName = isImageName;
})(typeof globalThis !== 'undefined' ? globalThis : window);
