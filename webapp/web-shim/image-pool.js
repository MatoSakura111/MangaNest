/**
 * Fixed-capacity LRU ObjectURL pool with automatic URL.revokeObjectURL() eviction.
 * Prevents browser memory exhaustion during long reading or large bookshelf scrolling.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});

  function ImagePool(maxEntries) {
    this.maxEntries = Math.max(8, Number(maxEntries) || 96);
    this.entries = new Map();
    this.inFlight = new Map();
  }

  ImagePool.prototype.get = function (key) {
    var rec = this.entries.get(key);
    if (!rec) return null;
    this.entries.delete(key);
    this.entries.set(key, rec);
    return rec.url;
  };

  ImagePool.prototype.putBlob = function (key, blob) {
    var prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      if (prev.url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(prev.url); } catch (e) { }
      }
    }
    var url = URL.createObjectURL(blob);
    this.entries.set(key, { url: url, size: blob.size || 0 });
    this.evictIfNeeded();
    return url;
  };

  ImagePool.prototype.getOrLoad = function (key, loader) {
    var hit = this.get(key);
    if (hit) return Promise.resolve(hit);
    var pending = this.inFlight.get(key);
    if (pending) return pending;

    var self = this;
    var p = Promise.resolve()
      .then(loader)
      .then(function (blob) {
        if (!blob) return '';
        return self.putBlob(key, blob);
      })
      .finally(function () {
        self.inFlight.delete(key);
      });
    this.inFlight.set(key, p);
    return p;
  };

  ImagePool.prototype.evictIfNeeded = function () {
    while (this.entries.size > this.maxEntries) {
      var oldest = this.entries.keys().next().value;
      var rec = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (rec && rec.url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(rec.url); } catch (e) { }
      }
    }
  };

  ImagePool.prototype.clear = function () {
    this.entries.forEach(function (rec) {
      if (rec && rec.url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(rec.url); } catch (e) { }
      }
    });
    this.entries.clear();
    this.inFlight.clear();
  };

  ImagePool.prototype.stats = function () {
    var bytes = 0;
    this.entries.forEach(function (r) { bytes += r.size || 0; });
    return { count: this.entries.size, max: this.maxEntries, bytes: bytes };
  };

  MHWEB.ImagePool = ImagePool;
})(typeof globalThis !== 'undefined' ? globalThis : window);
