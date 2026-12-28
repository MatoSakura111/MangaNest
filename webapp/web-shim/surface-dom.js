/** 子模块：surface-dom.js（从 player-surface.js 拆分）：播放器 DOM 构建、视频事件、音量与轨道管理。 */
window.MHSURFACE_DOM = function (C) {
  'use strict';
  var WebPlayerSurface = C.WebPlayerSurface, MHWEB = C.MHWEB, root = C.root, loadHlsJs = C.loadHlsJs;
  WebPlayerSurface.prototype.ensureDOM = function () {
    if (this.el && document.contains(this.el)) return this.el;
    var wrap = document.createElement('div');
    wrap.id = 'mhWebPlayerSurface';
    wrap.setAttribute('aria-hidden', 'true');
    /* z-index 2：高于 #bgLayer(0)/#bgTint(1)/#glassLayer(1)，仍低于 .modal(90)。
       宿主把整个 #pdStage 的矩形交给这里，画面按 contain 居中，留白即播放器黑底。 */
    wrap.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2;'
      + 'pointer-events:none;background:#000;overflow:hidden;display:none;';

    var video = document.createElement('video');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.referrerPolicy = 'no-referrer';
    video.preload = 'auto';
    video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;background:#000;';

    var canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';

    wrap.appendChild(video);
    wrap.appendChild(canvas);

    var bgLayer = document.getElementById('bgLayer');
    if (bgLayer && bgLayer.parentNode) {
      bgLayer.parentNode.insertBefore(wrap, bgLayer);
    } else if (document.body) {
      document.body.insertBefore(wrap, document.body.firstChild);
    }

    this.el = wrap;
    this.video = video;
    this.canvas = canvas;
    this.ass = new MHWEB.ass.AssCanvasRenderer(video, canvas);
    this.bindVideoEvents();
    return wrap;
  };

  WebPlayerSurface.prototype.bindVideoEvents = function () {
    var self = this;
    var v = this.video;

    v.addEventListener('loadstart', function () {
      if (self.state.alive) {
        self.state.phase = 'opening';
        self.state.buffering = true;
      }
    });
    v.addEventListener('loadedmetadata', function () {
      self.state.duration = isFinite(v.duration) ? v.duration : 0;
      self.state.width = v.videoWidth || 0;
      self.state.height = v.videoHeight || 0;
      self.state.videoWidth = v.videoWidth || 0;
      self.state.videoHeight = v.videoHeight || 0;
      self.state.videoAspect = (v.videoWidth > 0 && v.videoHeight > 0)
        ? (v.videoWidth / v.videoHeight)
        : 0;
      self.rebuildTracks();
      if (self.ass) self.ass.resize();
    });
    v.addEventListener('loadeddata', function () {
      if (self.state.phase === 'opening') {
        self.state.phase = 'loading';
      }
    });
    v.addEventListener('playing', function () {
      self.state.phase = 'playing';
      self.state.playing = true;
      self.state.paused = false;
      self.state.buffering = false;
      self.state.ended = false;
      self.state.error = '';
    });
    v.addEventListener('pause', function () {
      if (!v.ended && self.state.phase !== 'opening' && self.state.phase !== 'loading' && self.state.phase !== 'idle') {
        self.state.phase = 'paused';
      }
      self.state.playing = false;
      self.state.paused = true;
    });
    v.addEventListener('waiting', function () {
      if (self.state.alive && !v.ended) self.state.buffering = true;
    });
    v.addEventListener('stalled', function () {
      if (self.state.alive && !v.ended && !v.paused && v.readyState < 3) self.state.buffering = true;
    });
    v.addEventListener('seeking', function () {
      if (self.state.alive && !v.ended) self.state.buffering = true;
    });
    v.addEventListener('seeked', function () {
      if (v.readyState >= 3) self.state.buffering = false;
    });
    v.addEventListener('canplay', function () {
      if (self.state.phase === 'playing' && v.readyState >= 3) self.state.buffering = false;
    });
    v.addEventListener('canplaythrough', function () {
      self.state.buffering = false;
    });
    v.addEventListener('timeupdate', function () {
      self.state.pos = isFinite(v.currentTime) ? v.currentTime : 0;
      if (isFinite(v.duration) && v.duration > 0) self.state.duration = v.duration;
    });
    v.addEventListener('ended', function () {
      self.state.ended = true;
      self.state.playing = false;
      self.state.paused = true;
      self.state.phase = 'paused';
    });
    v.addEventListener('error', function () {
      if (self._fallbackProxyUrl && !self._usedProxyFallback) {
        self._usedProxyFallback = true;
        var resumeAt = isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : (self._pendingStart || 0);
        self.state.phase = 'opening';
        self.state.error = '';
        v.referrerPolicy = 'same-origin';
        v.src = self._fallbackProxyUrl;
        v.load();
        if (resumeAt > 0) {
          v.addEventListener('loadedmetadata', function onFallbackMeta() {
            v.removeEventListener('loadedmetadata', onFallbackMeta);
            try { v.currentTime = resumeAt; } catch (e) { }
          });
        }
        v.play().catch(function () { self.state.phase = 'paused'; });
        return;
      }
      var code = v.error ? v.error.code : 0;
      var isOnline = self.state.kind === 'url';
      var msg = code === 4
        ? (isOnline
          ? '当前在线流浏览器不支持或拉流失败（可能是 HEVC 编码或线路异常），建议点右上角换源/换线路，或使用桌面端 mpv'
          : '浏览器不支持该视频编码（例如 HEVC/MKV 特殊封装，建议使用桌面端 mpv 或转换为 MP4/WebM）')
        : (code === 2
          ? (isOnline ? '在线视频流读取中断，请重试或点右上角换源' : '视频网络流读取中断')
          : (isOnline ? '在线视频解码失败，建议点右上角换源/换线路' : '视频解码失败'));
      self.state.error = msg;
      self.state.phase = 'error';
      self.state.alive = false;
      self.state.buffering = false;
    });
  };

  WebPlayerSurface.prototype.applyVolume = function (val) {
    var clamped = Math.max(0, Math.min(200, Number(val) || 0));
    this.state.volume = clamped;
    if (!this.video) return;
    if (clamped <= 100 || !this._canBoostAudio) {
      this.video.volume = Math.min(1, clamped / 100);
      if (this.gainNode) this.gainNode.gain.value = 1;
    } else {
      this.video.volume = 1;
      this.ensureGainNode();
      if (this.gainNode) this.gainNode.gain.value = clamped / 100;
    }
  };

  WebPlayerSurface.prototype.ensureGainNode = function () {
    if (this.gainNode || !this.video) return;
    var AC = root.AudioContext || root.webkitAudioContext;
    if (!AC) return;
    try {
      this.audioCtx = new AC();
      this.sourceNode = this.audioCtx.createMediaElementSource(this.video);
      this.gainNode = this.audioCtx.createGain();
      this.sourceNode.connect(this.gainNode);
      this.gainNode.connect(this.audioCtx.destination);
      this._audioBound = true;
    } catch (e) {
      this.gainNode = null;
    }
  };

  WebPlayerSurface.prototype.recreateVideo = function () {
    if (!this.el || !this.video) return;
    var old = this.video;
    try { old.pause(); old.removeAttribute('src'); old.load(); } catch (e) { }
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch (e) { }
      this.audioCtx = null;
    }
    this.sourceNode = null;
    this.gainNode = null;
    this._audioBound = false;
    var nv = document.createElement('video');
    nv.playsInline = true;
    nv.setAttribute('playsinline', '');
    nv.setAttribute('webkit-playsinline', '');
    nv.preload = 'auto';
    nv.style.cssText = old.style.cssText;
    if (old.parentNode === this.el) this.el.replaceChild(nv, old);
    else this.el.insertBefore(nv, this.canvas || null);
    this.video = nv;
    if (this.ass) this.ass.video = nv;
    this.bindVideoEvents();
  };

  WebPlayerSurface.prototype.applyAspect = function (aspect) {
    this.state.aspect = String(aspect || 'auto');
    if (!this.video) return;
    var a = this.state.aspect;
    if (a === 'fill' || a === 'cover') {
      this.video.style.objectFit = 'cover';
      this.video.style.transform = '';
    } else if (a === 'stretch') {
      this.video.style.objectFit = 'fill';
      this.video.style.transform = '';
    } else {
      this.video.style.objectFit = 'contain';
      this.video.style.transform = '';
    }
  };

  WebPlayerSurface.prototype.rebuildTracks = function () {
    var list = [{ type: 'audio', id: 1, title: '默认音轨', lang: '', selected: true }];
    if (this.video && this.video.audioTracks && this.video.audioTracks.length > 1) {
      list = [];
      for (var i = 0; i < this.video.audioTracks.length; i += 1) {
        var at = this.video.audioTracks[i];
        list.push({
          type: 'audio',
          id: i + 1,
          title: at.label || ('音轨 ' + (i + 1)),
          lang: at.language || '',
          selected: !!at.enabled,
        });
      }
    }
    for (var j = 0; j < this.subTracks.length; j += 1) {
      var st = this.subTracks[j];
      list.push({
        type: 'sub',
        id: st.id,
        title: st.title,
        lang: st.lang || '',
        selected: String(this.state.sid) === String(st.id),
      });
    }
    this.state.tracks = list;
  };

  WebPlayerSurface.prototype.selectSubTrack = async function (sid) {
    if (sid === null || sid === undefined || String(sid) === 'no' || String(sid) === '' || sid === false) {
      this.state.sid = 'no';
      if (this.ass) this.ass.setVisible(false);
      this.rebuildTracks();
      return;
    }
    var target = null;
    for (var i = 0; i < this.subTracks.length; i += 1) {
      if (String(this.subTracks[i].id) === String(sid)) { target = this.subTracks[i]; break; }
    }
    if (!target) return;
    if (!target.parsed && target.loader) {
      try {
        var text = await target.loader();
        target.parsed = MHWEB.ass.parseSubtitleText(text, target.title);
      } catch (e) { }
    }
    if (target.parsed && this.ass) {
      this.state.sid = target.id;
      this.ass.setVisible(true);
      this.ass.setTrack(target.parsed);
      this.rebuildTracks();
    }
  };

  WebPlayerSurface.prototype.addSubtitleFile = async function (name, text, autoSelect) {
    var id = this.nextSubId++;
    var parsed = MHWEB.ass.parseSubtitleText(text, name);
    this.subTracks.push({ id: id, title: name, lang: '', parsed: parsed });
    if (autoSelect !== false) {
      await this.selectSubTrack(id);
    } else {
      this.rebuildTracks();
    }
    return id;
  };

  WebPlayerSurface.prototype.applyLayout = function (rect) {
    if (!rect || typeof rect !== 'object') return;
    this.rect = rect;
    this.ensureDOM();
    var z = (typeof document !== 'undefined' && document.documentElement)
      ? (parseFloat(document.documentElement.style.zoom) || 1)
      : 1;
    var inv = z > 1.01 ? (1 / z) : 1;
    var w = Math.max(0, Math.round((Number(rect.w) || 0) * inv));
    var h = Math.max(0, Math.round((Number(rect.h) || 0) * inv));
    var x = Math.round((Number(rect.x) || 0) * inv);
    var y = Math.round((Number(rect.y) || 0) * inv);
    var r = Math.max(0, Math.round((Number(rect.r) || 0) * inv));
    this.el.style.left = x + 'px';
    this.el.style.top = y + 'px';
    this.el.style.width = w + 'px';
    this.el.style.height = h + 'px';
    this.el.style.borderRadius = r > 0 ? (r + 'px') : '0px';
    this.el.style.display = (this.attached && this.visible && w > 0 && h > 0) ? 'block' : 'none';
    if (this.ass) this.ass.resize();
  };

  WebPlayerSurface.prototype.warm = function () {
    this.ensureDOM();
    loadHlsJs();
    return { ok: true };
  };

  WebPlayerSurface.prototype.attach = function (rect) {
    this.ensureDOM();
    this.attached = true;
    this.applyLayout(rect);
    return { ok: true };
  };

  WebPlayerSurface.prototype.setVideoVisible = function (show) {
    this.visible = !!show;
    if (this.el) {
      var hasDim = (Number(this.rect.w) || 0) > 0 && (Number(this.rect.h) || 0) > 0;
      this.el.style.display = (this.attached && this.visible && hasDim) ? 'block' : 'none';
    }
    if (this.visible && this.ass) this.ass.resize();
    return { ok: true };
  };

  WebPlayerSurface.prototype.cleanupMedia = function () {
    if (this.hls) {
      try { this.hls.destroy(); } catch (e) { }
      this.hls = null;
    }
    if (this.video) {
      try { this.video.pause(); } catch (e) { }
      this.video.removeAttribute('src');
      this.video.load();
    }
    if (this.objectUrl) {
      try { URL.revokeObjectURL(this.objectUrl); } catch (e) { }
      this.objectUrl = '';
    }
    if (this.ass) {
      this.ass.setTrack(null);
    }
    this.subTracks = [];
    this.nextSubId = 1;
    this.state.sid = 'no';
    this.state.tracks = [];
    this.state.chapters = [];
    this._fallbackProxyUrl = '';
    this._usedProxyFallback = false;
    this._canBoostAudio = false;
    this._thumbCache = null;
    if (this._thumbVideo) {
      try { this._thumbVideo.pause(); this._thumbVideo.removeAttribute('src'); this._thumbVideo.load(); } catch (e) { }
      this._thumbVideo = null;
    }
    this._thumbSrc = '';
  };

};
