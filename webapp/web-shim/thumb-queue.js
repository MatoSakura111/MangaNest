/**
 * Off-main-thread thumbnail generation queue with IndexedDB persistent caching.
 * Limits concurrent decode workers so UI frame pacing stays smooth under heavy load.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});

  function ThumbQueue(opts) {
    opts = opts || {};
    this.concurrency = Math.max(1, Math.min(2, Number(opts.concurrency) || 2));
    this.maxWidth = Number(opts.maxWidth) || 320;
    this.quality = Number(opts.quality) || 0.78;
    this.worker = null;
    this.restartCount = 0;
    this.seq = 0;
    this.pending = new Map();
    this.inFlight = new Map();
    this.activeCount = 0;
    this.queue = [];
    this.writeCount = 0;
    this.initWorker();
  }

  ThumbQueue.prototype.initWorker = function () {
    if (typeof Worker === 'undefined') return;
    try {
      this.worker = new Worker('/web-shim/thumb-worker.js');
      var self = this;
      this.worker.onmessage = function (ev) {
        var d = ev.data || {};
        var job = self.pending.get(d.id);
        if (!job) return;
        self.pending.delete(d.id);
        if (d.error) job.reject(new Error(d.error));
        else job.resolve(d.blob);
      };
      this.worker.onerror = function (err) {
        var w = self.worker;
        self.worker = null;
        if (w) { try { w.terminate(); } catch (e) { } }
        var reason = (err && err.message) ? new Error(err.message) : new Error('thumb-worker failed');
        self.pending.forEach(function (job) {
          try { job.reject(reason); } catch (e) { }
        });
        self.pending.clear();
        if (self.restartCount < 3) {
          self.restartCount += 1;
          self.initWorker();
        }
      };
    } catch (e) {
      this.worker = null;
    }
  };

  ThumbQueue.prototype.resizeBlob = function (blob) {
    if (!this.worker) return Promise.resolve(blob);
    var self = this;
    var id = ++this.seq;
    return new Promise(function (resolve, reject) {
      self.pending.set(id, { resolve: resolve, reject: reject });
      try {
        self.worker.postMessage({ id: id, blob: blob, maxWidth: self.maxWidth, quality: self.quality });
      } catch (err) {
        self.pending.delete(id);
        reject(err);
      }
    }).catch(function () {
      return blob;
    });
  };

  ThumbQueue.prototype.getOrBuild = function (cacheKey, mtime, loadRawBlob) {
    if (this.inFlight.has(cacheKey)) return this.inFlight.get(cacheKey);
    var self = this;
    var p = (async function () {
      try {
        var cached = await MHWEB.idb.get('thumbs', cacheKey);
        if (cached && cached.blob && (!mtime || cached.mtime === mtime)) {
          return cached.blob;
        }
      } catch (e) { }

      var resized = await self.enqueue(async function () {
        var raw = await loadRawBlob();
        if (!raw) return null;
        return self.resizeBlob(raw);
      });
      if (resized) {
        MHWEB.idb.set('thumbs', cacheKey, { blob: resized, mtime: mtime || 0, at: Date.now() }).then(function () {
          self.writeCount += 1;
          if (self.writeCount % 50 === 0 && typeof MHWEB.idb.evictLRU === 'function') {
            MHWEB.idb.evictLRU('thumbs', 1500, 150 * 1024 * 1024).catch(function () { });
          }
        }).catch(function () { });
      }
      return resized;
    })().finally(function () {
      self.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, p);
    return p;
  };

  ThumbQueue.prototype.enqueue = function (fn) {
    var self = this;
    return new Promise(function (resolve, reject) {
      self.queue.push({ fn: fn, resolve: resolve, reject: reject });
      self.drain();
    });
  };

  ThumbQueue.prototype.drain = function () {
    var self = this;
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      var task = this.queue.shift();
      this.activeCount += 1;
      Promise.resolve()
        .then(task.fn)
        .then(task.resolve, task.reject)
        .finally(function () {
          self.activeCount -= 1;
          self.drain();
        });
    }
  };

  MHWEB.ThumbQueue = ThumbQueue;
})(typeof globalThis !== 'undefined' ? globalThis : window);
