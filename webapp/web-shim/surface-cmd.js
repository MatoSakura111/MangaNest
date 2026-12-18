/** 子模块：surface-cmd.js（从 player-surface.js 拆分）：播放器控制指令、截图、字幕选择与状态查询。 */
window.MHSURFACE_CMD = function (C) {
  'use strict';
  var WebPlayerSurface = C.WebPlayerSurface;
  WebPlayerSurface.prototype.cmd = async function (action, arg) {
    var v = this.video;
    if (!v) return { ok: false, error: '播放器未初始化' };
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      try { this.audioCtx.resume(); } catch (e) { }
    }
    switch (String(action || '')) {
      case 'toggle':
        if (v.paused || v.ended) {
          if (v.ended) v.currentTime = 0;
          await v.play().catch(function () { });
        } else {
          v.pause();
        }
        return { ok: true };
      case 'pause':
        if (arg === false) await v.play().catch(function () { });
        else v.pause();
        return { ok: true };
      case 'play':
        await v.play().catch(function () { });
        return { ok: true };
      case 'seek': {
        this._pendingSeekTarget = null;
        var stgt = Math.max(0, Math.min(isFinite(v.duration) ? v.duration : 1e9, Number(arg) || 0));
        v.currentTime = stgt;
        this.state.pos = stgt;
        return { ok: true, pos: stgt };
      }
      case 'seek_preview': {
        var ptgt = Math.max(0, Math.min(isFinite(v.duration) ? v.duration : 1e9, Number(arg) || 0));
        this._pendingSeekTarget = ptgt;
        this._pendingSeekAt = Date.now();
        if (typeof v.fastSeek === 'function') v.fastSeek(ptgt);
        else v.currentTime = ptgt;
        this.state.pos = ptgt;
        return { ok: true, pos: ptgt };
      }
      case 'seek_rel': {
        var isObj = arg && typeof arg === 'object';
        var deltaVal = isObj ? (Number(arg.delta) || 0) : (Number(arg) || 0);
        var isFast = !!(isObj && arg.fast);
        var nowMs = Date.now();
        var base = (this._pendingSeekTarget !== null && this._pendingSeekTarget !== undefined
          && (nowMs - (this._pendingSeekAt || 0) < 900))
          ? this._pendingSeekTarget
          : (v.currentTime || 0);
        var maxT = isFinite(v.duration) ? v.duration : 1e9;
        var nextT = Math.max(0, Math.min(maxT, base + deltaVal));
        this._pendingSeekTarget = nextT;
        this._pendingSeekAt = nowMs;
        if (isFast && typeof v.fastSeek === 'function') v.fastSeek(nextT);
        else v.currentTime = nextT;
        this.state.pos = nextT;
        return { ok: true, pos: nextT };
      }
      case 'fast_seek_end':
        return { ok: true };
      case 'frame_step': {
        this._pendingSeekTarget = null;
        if (!v.paused) v.pause();
        var stepDir = Number(arg) < 0 ? -1 : 1;
        var maxF = isFinite(v.duration) ? v.duration : 1e9;
        v.currentTime = Math.max(0, Math.min(maxF, (v.currentTime || 0) + stepDir * (1 / 24)));
        this.state.pos = v.currentTime;
        return { ok: true };
      }
      case 'volume':
        this.applyVolume(arg);
        return { ok: true };
      case 'mute':
        this.state.mute = !!arg;
        v.muted = this.state.mute;
        return { ok: true };
      case 'speed': {
        var sp = Math.max(0.25, Math.min(4, Number(arg) || 1));
        this.state.speed = sp;
        if (this.state.holdBaseSpeed) {
          this.state.holdBaseSpeed = sp;
        } else {
          v.playbackRate = sp;
        }
        return { ok: true };
      }
      case 'hold_speed': {
        var hm = Math.max(1, Math.min(4, Number(arg) || 2));
        this.state.holdRate = hm;
        if (!this.state.holdBaseSpeed) this.state.holdBaseSpeed = this.state.speed || 1;
        if (!this._rewTimer) v.playbackRate = hm;
        return { ok: true };
      }
      case 'hold': {
        if (this._rewTimer) { clearInterval(this._rewTimer); this._rewTimer = 0; }
        if (!this.state.holdBaseSpeed) this.state.holdBaseSpeed = this.state.speed || 1;
        this.state.holdRate = 2.0;
        if (Number(arg) > 0) {
          v.playbackRate = 2.0;
        } else if (Number(arg) < 0) {
          var selfHold = this;
          this._rewTimer = setInterval(function () {
            if (!selfHold.video) return;
            var r = selfHold.state.holdRate || 2.0;
            selfHold.video.currentTime = Math.max(0, (selfHold.video.currentTime || 0) - r * 0.2);
            selfHold.state.pos = selfHold.video.currentTime;
          }, 200);
        }
        return { ok: true };
      }
      case 'hold_end':
        if (this._rewTimer) { clearInterval(this._rewTimer); this._rewTimer = 0; }
        this.state.holdRate = 0;
        if (this.state.holdBaseSpeed) {
          v.playbackRate = this.state.holdBaseSpeed;
          this.state.holdBaseSpeed = 0;
        }
        return { ok: true };
      case 'aspect':
        this.applyAspect(arg);
        return { ok: true };
      case 'sub':
      case 'sid':
        await this.selectSubTrack(arg);
        return { ok: true };
      case 'audio':
      case 'aid':
        if (v.audioTracks && v.audioTracks.length) {
          var idx = Math.max(0, (Number(arg) || 1) - 1);
          for (var i = 0; i < v.audioTracks.length; i += 1) {
            v.audioTracks[i].enabled = (i === idx);
          }
          this.state.aid = String(idx + 1);
          this.rebuildTracks();
        }
        return { ok: true };
      case 'sub_delay': {
        var sd = Math.max(-60, Math.min(60, Number(arg) || 0));
        this.state.subDelay = Math.round(sd * 100) / 100;
        if (this.ass) this.ass.setOffset(this.state.subDelay);
        return { ok: true };
      }
      case 'sub_scale': {
        var sc = Math.max(0.5, Math.min(2.0, Number(arg) || 1));
        this.state.subScale = Math.round(sc * 100) / 100;
        if (this.ass && typeof this.ass.setScale === 'function') this.ass.setScale(this.state.subScale);
        return { ok: true };
      }
      case 'sub_pos': {
        var sp = Math.max(60, Math.min(100, Math.round(Number(arg) || 100)));
        this.state.subPos = sp;
        if (this.ass && typeof this.ass.setPos === 'function') this.ass.setPos(sp);
        return { ok: true };
      }
      case 'sub_add':
        return { ok: true };
      default:
        return { ok: true };
    }
  };

  /** 网页版进度条悬停缩略图：复用单个离屏静音 <video> 抽 200×112 JPEG dataURL，带 LRU 缓存。 */
  WebPlayerSurface.prototype.captureThumb = function (sec) {
    var self = this;
    var src = this.objectUrl || '';
    if (!src || this.state.kind === 'url') return Promise.resolve('');
    var key = Math.max(0, Math.round(Number(sec) || 0));
    if (!this._thumbCache) this._thumbCache = new Map();
    if (this._thumbCache.has(key)) return Promise.resolve(this._thumbCache.get(key));
    if (this._thumbBusy) return Promise.resolve('');
    this._thumbBusy = true;
    return new Promise(function (resolve) {
      var done = function (url) {
        self._thumbBusy = false;
        resolve(url || '');
      };
      try {
        var tv = self._thumbVideo;
        if (!tv || self._thumbSrc !== src) {
          tv = document.createElement('video');
          tv.muted = true;
          tv.preload = 'metadata';
          tv.playsInline = true;
          tv.src = src;
          self._thumbVideo = tv;
          self._thumbSrc = src;
        }
        var timer = setTimeout(function () { done(''); }, 1200);
        var draw = function () {
          clearTimeout(timer);
          try {
            var c = self._thumbCanvas || (self._thumbCanvas = document.createElement('canvas'));
            c.width = 200; c.height = 112;
            c.getContext('2d').drawImage(tv, 0, 0, 200, 112);
            var dataUrl = c.toDataURL('image/jpeg', 0.72);
            if (self._thumbCache.size >= 40) {
              var firstKey = self._thumbCache.keys().next().value;
              self._thumbCache.delete(firstKey);
            }
            self._thumbCache.set(key, dataUrl);
            done(dataUrl);
          } catch (e) { done(''); }
        };
        var doSeek = function () {
          tv.addEventListener('seeked', draw, { once: true });
          try { tv.currentTime = Math.min(key, Math.max(0, (tv.duration || key) - 0.5)); }
          catch (e) { clearTimeout(timer); done(''); }
        };
        if (tv.readyState >= 1) doSeek();
        else tv.addEventListener('loadedmetadata', doSeek, { once: true });
      } catch (e) { done(''); }
    });
  };

  WebPlayerSurface.prototype.screenshot = function () {
    if (!this.video || !this.video.videoWidth) {
      return { ok: false, error: '画面尚未就绪' };
    }
    try {
      var c = document.createElement('canvas');
      c.width = this.video.videoWidth;
      c.height = this.video.videoHeight;
      var ctx = c.getContext('2d');
      ctx.drawImage(this.video, 0, 0, c.width, c.height);
      if (this.canvas && this.ass && this.ass.visible && this.ass.track) {
        ctx.drawImage(this.canvas, 0, 0, c.width, c.height);
      }
      var url = c.toDataURL('image/png');
      var a = document.createElement('a');
      a.href = url;
      a.download = 'manganest-shot-' + Date.now() + '.png';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return { ok: true, path: a.download };
    } catch (e) {
      return { ok: false, error: '跨域视频无法直接截图' };
    }
  };

  WebPlayerSurface.prototype.pickSubtitleFile = function () {
    var self = this;
    return new Promise(function (resolve) {
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.ass,.ssa,.srt,.vtt';
      inp.style.display = 'none';
      document.body.appendChild(inp);
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        if (inp.parentNode) inp.parentNode.removeChild(inp);
        resolve(res);
      }
      inp.addEventListener('cancel', function () { finish({ ok: false, canceled: true }); });
      inp.onchange = async function () {
        var f = inp.files && inp.files[0];
        if (!f) { finish({ ok: false, canceled: true }); return; }
        try {
          var text = await f.text();
          var id = await self.addSubtitleFile(f.name, text, true);
          finish({ ok: true, id: id, name: f.name, path: 'sub://' + id });
        } catch (e) {
          finish({ ok: false, error: String((e && e.message) || e) });
        }
      };
      window.addEventListener('focus', function onFocus() {
        window.removeEventListener('focus', onFocus);
        setTimeout(function () {
          if (!settled && (!inp.files || !inp.files.length)) finish({ ok: false, canceled: true });
        }, 600);
      });
      inp.click();
    });
  };

  WebPlayerSurface.prototype.mediaInfo = function () {
    var v = this.video;
    return {
      ok: true,
      title: this.state.title,
      path: this.state.path,
      width: (v && v.videoWidth) || 0,
      height: (v && v.videoHeight) || 0,
      duration: (v && isFinite(v.duration)) ? v.duration : 0,
      speed: this.state.speed,
      tracks: this.state.tracks,
      engine: 'HTML5 Video + Canvas ASS',
    };
  };

  WebPlayerSurface.prototype.detach = function () {
    if (this._rewTimer) { clearInterval(this._rewTimer); this._rewTimer = 0; }
    this._pendingSeekTarget = null;
    this.state.holdRate = 0;
    this.state.holdBaseSpeed = 0;
    this._openSeq += 1;
    this.attached = false;
    this.visible = false;
    this.cleanupMedia();
    this.state.alive = false;
    this.state.phase = 'idle';
    if (this.el) this.el.style.display = 'none';
    return { ok: true };
  };

  WebPlayerSurface.prototype.getState = function () {
    if (this.video && this.state.alive) {
      this.state.pos = isFinite(this.video.currentTime) ? this.video.currentTime : 0;
      if (isFinite(this.video.duration) && this.video.duration > 0) {
        this.state.duration = this.video.duration;
      }
      if (this.state.phase === 'playing' && !this.video.paused && !this.video.ended && (this.video.readyState < 3 || this.video.seeking)) {
        this.state.buffering = true;
      }
    }
    return Object.assign({}, this.state);
  };
};
