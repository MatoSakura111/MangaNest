/**
 * MangaNest Web Shim — Persistent IndexedDB storage & shared pure utilities.
 * Stores all lightweight state, FileSystemDirectoryHandles, cached thumbnails, and blobs.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});

  var DB_NAME = 'manganest_web_v2';
  var DB_VERSION = 1;
  var STORES = ['kv', 'handles', 'thumbs', 'blobs'];

  var CRITICAL_KV = {
    progress: 1, anime_watch: 1, anime_online_watch: 1, config: 1,
    anime_seen: 1, anime_series_done: 1, anime_online: 1, anime_online_tombstones: 1, book_meta: 1,
  };

  var dbPromise = null;
  var memKv = Object.create(null);

  var status = { mode: 'unknown', error: '', reason: '', message: '', at: 0 };

  function degradedWarning(reason) {
    if (reason === 'blocked') return '另一标签页正在升级存储，请关闭其它标签页后刷新';
    return '浏览器存储不可用（可能无痕模式/站点数据被禁用/空间不足）：当前进度与收藏不会保存，刷新即丢';
  }

  function showStorageBanner(message) {
    try {
      if (typeof document === 'undefined' || !document) return;
      var el = document.getElementById && document.getElementById('mhStorageBanner');
      if (!el) {
        if (!document.body || !document.createElement) return;
        el = document.createElement('div');
        el.id = 'mhStorageBanner';
        el.setAttribute('role', 'alert');
        el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483000;padding:8px 14px;'
          + 'background:#8a1c1c;color:#fff;font-size:13px;line-height:1.4;text-align:center;';
        document.body.appendChild(el);
      }
      if (el.textContent !== message) el.textContent = message;
      el.hidden = false;
    } catch (e) { /* DOM 不可用时仅保留 status/事件 */ }
  }

  function broadcastDegraded() {
    try {
      if (!root || typeof root.dispatchEvent !== 'function') return;
      var ev;
      if (typeof root.CustomEvent === 'function') {
        ev = new root.CustomEvent('mh:storage-degraded', { detail: status });
      } else if (typeof document !== 'undefined' && document && typeof document.createEvent === 'function') {
        ev = document.createEvent('CustomEvent');
        ev.initCustomEvent('mh:storage-degraded', false, false, status);
      } else {
        ev = { type: 'mh:storage-degraded', detail: status };
      }
      root.dispatchEvent(ev);
    } catch (e) { /* 事件不可用不影响降级状态 */ }
  }

  function degrade(reason, err) {
    var msg = degradedWarning(reason);
    var detail = String((err && err.message) || err || reason || 'storage degraded');
    var changed = status.mode !== 'memory' || status.reason !== reason;
    status.mode = 'memory';
    status.reason = reason || 'error';
    status.error = detail;
    status.message = msg;
    status.at = Date.now();
    MHWEB.idb.status = status;
    showStorageBanner(msg);
    if (changed) broadcastDegraded();
    var e = new Error(msg + ' (' + detail + ')');
    e.degraded = true;
    e.persisted = false;
    e.reason = status.reason;
    e.cause = err;
    return e;
  }

  function isDegraded() { return status.mode === 'memory'; }

  function ensureStores(db) {
    for (var i = 0; i < STORES.length; i += 1) {
      if (!db.objectStoreNames.contains(STORES[i])) {
        db.createObjectStore(STORES[i]);
      }
    }
  }

  function hasStore(db, store) {
    try { return !!(db && db.objectStoreNames && db.objectStoreNames.contains(store)); }
    catch (e) { return false; }
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
      dbPromise = null;
      return Promise.reject(degrade('unavailable', new Error('IndexedDB unavailable')));
    }
    dbPromise = new Promise(function (resolve, reject) {
      var req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        dbPromise = null;
        reject(degrade('open-error', e));
        return;
      }
      req.onupgradeneeded = function (ev) {
        var db = req.result;
        var oldVersion = (ev && Number(ev.oldVersion)) || 0;
        // DS-12: 任何 schema 变更都靠 oldVersion 分支幂等建 store/回填，严禁删库兜底。
        ensureStores(db);
        if (oldVersion > 0) status.upgradedFrom = oldVersion;
      };
      req.onsuccess = function () {
        var db = req.result;
        if (db) {
          db.onversionchange = function () {
            try { db.close(); } catch (e) { }
            dbPromise = null;
          };
        }
        if (status.mode !== 'idb') {
          status.mode = 'idb';
          status.error = '';
          status.reason = '';
          status.message = '';
          status.at = Date.now();
          MHWEB.idb.status = status;
        }
        resolve(db);
      };
      req.onerror = function () {
        dbPromise = null;
        var err = req.error || new Error('IndexedDB open failed');
        reject(degrade('open-error', err));
      };
      req.onblocked = function () {
        dbPromise = null;
        reject(degrade('blocked', new Error('open blocked by another tab')));
      };
    });
    return dbPromise;
  }

  function withDb(onDb, onMemory) {
    return openDb().then(function (db) {
      if (!db) return onMemory();
      return onDb(db);
    }, function (err) {
      if (err && err.degraded) return onMemory();
      throw err;
    });
  }

  function memoryWrite(store, key, value, del) {
    if (store === 'kv') {
      if (del) delete memKv[key];
      else memKv[key] = value;
    }
    return {
      ok: true, persisted: false, degraded: true, store: store, key: key,
      warning: degradedWarning(status.reason),
    };
  }

  function quotaError(er) {
    return !!(er && (er.name === 'QuotaExceededError' || Number(er.code) === 22));
  }

  function idbGet(store, key) {
    return withDb(function (db) {
      if (!hasStore(db, store)) return undefined;
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(store, 'readonly');
        } catch (e) {
          if (e && e.name === 'NotFoundError') { resolve(undefined); return; }
          reject(e);
          return;
        }
        var req;
        try {
          req = tx.objectStore(store).get(key);
        } catch (e) {
          if (e && e.name === 'NotFoundError') { resolve(undefined); return; }
          reject(e);
          return;
        }
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error('IndexedDB read failed')); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB read failed')); };
        tx.onabort = function () { reject(tx.error || new Error('IndexedDB read aborted')); };
      });
    }, function () {
      return store === 'kv' ? memKv[key] : undefined;
    });
  }

  function idbSet(store, key, value) {
    return withDb(function (db) {
      if (!hasStore(db, store)) return memoryWrite(store, key, value, false);
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(store, 'readwrite');
        } catch (e) {
          if (quotaError(e)) { reject(degrade('quota', e)); return; }
          reject(e);
          return;
        }
        var req;
        try {
          req = tx.objectStore(store).put(value, key);
        } catch (e) {
          if (e && e.name === 'NotFoundError') {
            resolve(memoryWrite(store, key, value, false));
            return;
          }
          reject(e);
          return;
        }
        tx.oncomplete = function () {
          if (store === 'kv') memKv[key] = value;
          resolve({ ok: true, persisted: true, store: store, key: key });
        };
        tx.onerror = function () {
          var er = tx.error || req.error || new Error('IndexedDB write failed');
          if (quotaError(er)) { reject(degrade('quota', er)); return; }
          reject(er);
        };
        tx.onabort = function () {
          var er = tx.error || new Error('IndexedDB write aborted');
          if (quotaError(er)) { reject(degrade('quota', er)); return; }
          reject(er);
        };
      });
    }, function () {
      return memoryWrite(store, key, value, false);
    });
  }

  function idbDel(store, key) {
    return withDb(function (db) {
      if (!hasStore(db, store)) return memoryWrite(store, key, undefined, true);
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(store, 'readwrite');
        } catch (e) {
          if (quotaError(e)) { reject(degrade('quota', e)); return; }
          reject(e);
          return;
        }
        var req;
        try {
          req = tx.objectStore(store).delete(key);
        } catch (e) {
          if (e && e.name === 'NotFoundError') {
            resolve(memoryWrite(store, key, undefined, true));
            return;
          }
          reject(e);
          return;
        }
        tx.oncomplete = function () {
          if (store === 'kv') delete memKv[key];
          resolve({ ok: true, persisted: true, store: store, key: key });
        };
        tx.onerror = function () {
          var er = tx.error || req.error || new Error('IndexedDB delete failed');
          if (quotaError(er)) { reject(degrade('quota', er)); return; }
          reject(er);
        };
        tx.onabort = function () {
          var er = tx.error || new Error('IndexedDB delete aborted');
          if (quotaError(er)) { reject(degrade('quota', er)); return; }
          reject(er);
        };
      });
    }, function () {
      return memoryWrite(store, key, undefined, true);
    });
  }

  function idbEntries(store) {
    return withDb(function (db) {
      if (!hasStore(db, store)) return [];
      return new Promise(function (resolve, reject) {
        var out = [];
        var tx;
        try { tx = db.transaction(store, 'readonly'); } catch (e) {
          if (e && e.name === 'NotFoundError') { resolve([]); return; }
          reject(e); return;
        }
        var req = tx.objectStore(store).openCursor();
        req.onsuccess = function () {
          var cur = req.result;
          if (!cur) { resolve(out); return; }
          out.push([cur.key, cur.value]);
          cur.continue();
        };
        req.onerror = function () { reject(req.error || new Error('IndexedDB cursor failed')); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB read failed')); };
        tx.onabort = function () { reject(tx.error || new Error('IndexedDB read aborted')); };
      });
    }, function () {
      if (store !== 'kv') return [];
      return Object.keys(memKv).map(function (k) { return [k, memKv[k]]; });
    });
  }

  function idbCursorStats(store) {
    return withDb(function (db) {
      if (!hasStore(db, store)) return { count: 0, bytes: 0 };
      return new Promise(function (resolve, reject) {
        var count = 0;
        var bytes = 0;
        var tx;
        try { tx = db.transaction(store, 'readonly'); } catch (e) {
          if (e && e.name === 'NotFoundError') { resolve({ count: 0, bytes: 0 }); return; }
          reject(e); return;
        }
        var req = tx.objectStore(store).openCursor();
        req.onsuccess = function () {
          var cur = req.result;
          if (!cur) { resolve({ count: count, bytes: bytes }); return; }
          count += 1;
          var v = cur.value;
          if (v && v.blob && typeof v.blob.size === 'number') bytes += v.blob.size;
          else if (v && typeof v.size === 'number') bytes += v.size;
          cur.continue();
        };
        req.onerror = function () { reject(req.error || new Error('IndexedDB cursor failed')); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB read failed')); };
        tx.onabort = function () { reject(tx.error || new Error('IndexedDB read aborted')); };
      });
    }, function () {
      if (store !== 'kv') return { count: 0, bytes: 0 };
      return { count: Object.keys(memKv).length, bytes: 0 };
    });
  }

  function idbEvictLRU(store, maxCount, maxBytes) {
    maxCount = Number(maxCount) || 1500;
    maxBytes = Number(maxBytes) || (150 * 1024 * 1024);
    return withDb(function (db) {
      if (!hasStore(db, store)) return { evicted: 0 };
      return new Promise(function (resolve, reject) {
        var meta = [];
        var totalBytes = 0;
        var tx = db.transaction(store, 'readonly');
        var req = tx.objectStore(store).openCursor();
        req.onsuccess = function () {
          var cur = req.result;
          if (!cur) {
            if (meta.length <= maxCount && totalBytes <= maxBytes) {
              resolve({ evicted: 0 });
              return;
            }
            meta.sort(function (a, b) { return a.at - b.at; });
            var toDelete = [];
            var remCount = meta.length;
            var remBytes = totalBytes;
            for (var i = 0; i < meta.length; i += 1) {
              if (remCount <= maxCount && remBytes <= maxBytes) break;
              toDelete.push(meta[i].key);
              remCount -= 1;
              remBytes -= meta[i].size;
            }
            if (!toDelete.length) { resolve({ evicted: 0 }); return; }
            var wtx = db.transaction(store, 'readwrite');
            var os = wtx.objectStore(store);
            for (var j = 0; j < toDelete.length; j += 1) os.delete(toDelete[j]);
            wtx.oncomplete = function () { resolve({ evicted: toDelete.length }); };
            wtx.onerror = function () { reject(wtx.error || new Error('IndexedDB LRU evict failed')); };
            return;
          }
          var v = cur.value;
          var sz = (v && v.blob && typeof v.blob.size === 'number') ? v.blob.size : ((v && typeof v.size === 'number') ? v.size : 0);
          var at = (v && typeof v.at === 'number') ? v.at : ((v && typeof v.mtime === 'number') ? v.mtime : 0);
          totalBytes += sz;
          meta.push({ key: cur.key, at: at, size: sz });
          cur.continue();
        };
        req.onerror = function () { reject(req.error || new Error('IndexedDB LRU scan failed')); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB LRU scan failed')); };
      });
    }, function () { return { evicted: 0 }; });
  }

  function idbClear(store) {
    return withDb(function (db) {
      if (!hasStore(db, store)) {
        if (store === 'kv') memKv = Object.create(null);
        return { ok: true, persisted: false, degraded: true, store: store, warning: degradedWarning(status.reason) };
      }
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).clear();
        tx.oncomplete = function () {
          if (store === 'kv') memKv = Object.create(null);
          resolve({ ok: true, persisted: true, store: store });
        };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB clear failed')); };
        tx.onabort = function () { reject(tx.error || new Error('IndexedDB clear aborted')); };
      });
    }, function () {
      if (store === 'kv') memKv = Object.create(null);
      return { ok: true, persisted: false, degraded: true, store: store, warning: degradedWarning(status.reason) };
    });
  }

  var collator = (typeof Intl !== 'undefined' && Intl.Collator)
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    : null;

  function naturalCompare(a, b) {
    var sa = String(a || '');
    var sb = String(b || '');
    if (collator) return collator.compare(sa, sb);
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
  }

  function normPath(p) {
    return String(p || '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase();
  }

  /**
   * Deterministic 48-bit safe-integer book ID (mirrors Rust blake2b-48 ID semantics).
   * Always returns a positive safe integer (> 0, < 2^48).
   */
  function hashBookId(pathStr) {
    var s = normPath(pathStr);
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b1;
    for (var i = 0; i < s.length; i += 1) {
      var ch = s.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (ch + i);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    var hi = (h2 & 0xffff) * 4294967296;
    var val = hi + h1;
    return val === 0 ? 1 : val;
  }

  /**
   * Fast header-only image dimension parser (JPEG, PNG, GIF, WebP).
   * Reads at most the first 64 KB so reader layout knows wide pages before full decode.
   */
  function parseImageSize(bytes) {
    if (!bytes || bytes.byteLength < 10) return null;
    var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (b.byteLength >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { w: dv.getUint32(16, false), h: dv.getUint32(20, false) };
    }
    // GIF: GIF87a / GIF89a
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
    }
    // WebP: RIFF....WEBP
    if (b.byteLength >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
      var chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (chunk === 'VP8X' && b.byteLength >= 30) {
        var w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
        var h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
        return { w: w, h: h };
      }
      if (chunk === 'VP8 ' && b.byteLength >= 30) {
        return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
      }
      if (chunk === 'VP8L' && b.byteLength >= 25) {
        var bits = dv.getUint32(21, true);
        return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
      }
    }
    // JPEG: FF D8
    if (b[0] === 0xff && b[1] === 0xd8) {
      var off = 2;
      while (off + 9 < b.byteLength) {
        if (b[off] !== 0xff) { off += 1; continue; }
        while (off < b.byteLength && b[off] === 0xff) off += 1;
        if (off >= b.byteLength) break;
        var marker = b[off];
        off += 1;
        if (marker === 0xd8 || marker === 0x01) continue;
        if (marker === 0xd9 || marker === 0xda) break;
        if (off + 2 > b.byteLength) break;
        var segLen = dv.getUint16(off, false);
        if (segLen < 2) break;
        var isSof = (marker >= 0xc0 && marker <= 0xc3)
          || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb)
          || (marker >= 0xcd && marker <= 0xcf);
        if (isSof && off + 7 <= b.byteLength) {
          return { h: dv.getUint16(off + 3, false), w: dv.getUint16(off + 5, false) };
        }
        off += segLen;
      }
    }
    return null;
  }

  function guessMime(name) {
    var lower = String(name || '').toLowerCase();
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.avif')) return 'image/avif';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    if (lower.endsWith('.svg')) return 'image/svg+xml';
    if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.mkv')) return 'video/x-matroska';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
    if (lower.endsWith('.ass') || lower.endsWith('.ssa') || lower.endsWith('.srt') || lower.endsWith('.vtt')) {
      return 'text/plain;charset=utf-8';
    }
    return 'application/octet-stream';
  }

  function idbNuke() {
    memKv = Object.create(null);
    return Promise.all(STORES.map(function (st) {
      return idbClear(st).catch(function () { });
    })).then(function () {
      var cur = dbPromise;
      dbPromise = null;
      if (!cur) return;
      return cur.then(function (db) {
        try { if (db && typeof db.close === 'function') db.close(); } catch (e) { }
      }).catch(function () { });
    }).then(function () {
      if (typeof indexedDB === 'undefined' || !indexedDB.deleteDatabase) return;
      var names = [DB_NAME, 'manganest_web_v1'];
      return Promise.all(names.map(function (name) {
        return new Promise(function (resolve) {
          try {
            var req = indexedDB.deleteDatabase(name);
            req.onsuccess = resolve;
            req.onerror = resolve;
            req.onblocked = resolve;
            setTimeout(resolve, 1500);
          } catch (e) { resolve(); }
        });
      }));
    });
  }

  function decodeSubtitleBytes(buf) {
    if (!buf) return '';
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(u8.subarray(3));
    }
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(u8);
    }
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(u8);
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch (e) {
      try {
        return new TextDecoder('gb18030').decode(u8);
      } catch (e2) {
        return new TextDecoder('utf-8').decode(u8);
      }
    }
  }

  MHWEB.idb = {
    get: idbGet,
    set: idbSet,
    del: idbDel,
    entries: idbEntries,
    cursorStats: idbCursorStats,
    evictLRU: idbEvictLRU,
    clear: idbClear,
    nuke: idbNuke,
    status: status,
    isDegraded: isDegraded,
    ensureStores: ensureStores,
  };
  MHWEB.util = {
    naturalCompare: naturalCompare,
    normPath: normPath,
    hashBookId: hashBookId,
    parseImageSize: parseImageSize,
    guessMime: guessMime,
    decodeSubtitleBytes: decodeSubtitleBytes,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
