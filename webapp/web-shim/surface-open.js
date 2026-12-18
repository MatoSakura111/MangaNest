/** 子模块：surface-open.js（从 player-surface.js 拆分）：播放器打开媒体、HLS/直链加载与字幕挂载。 */
window.MHSURFACE_OPEN = function (C) {
  'use strict';
  var WebPlayerSurface = C.WebPlayerSurface, MHWEB = C.MHWEB, root = C.root, hostOfUrl = C.hostOfUrl, loadHlsJs = C.loadHlsJs, proxyRequiredHosts = C.proxyRequiredHosts;
  WebPlayerSurface.prototype.open = async function (opts) {
    opts = opts || {};
    var seq = ++this._openSeq;
    this.ensureDOM();
    this.cleanupMedia();

    var path = String(opts.path || '');
    var url = String(opts.url || '');
    var title = String(opts.title || path.split('/').pop() || '播放器');
    var start = Math.max(0, Number(opts.start) || 0);
    var kind = opts.kind || (url && !path ? 'url' : 'file');

    this.state.alive = true;
    this.state.phase = 'opening';
    this.state.playing = false;
    this.state.paused = true;
    this.state.buffering = false;
    this.state.ended = false;
    this.state.pos = start;
    this.state.duration = 0;
    this.state.title = title;
    this.state.path = path || url;
    this.state.kind = kind;
    this.state.error = '';

    var playSrc = url;
    if (path && !url) {
      var directStreamUrl = /^webdav:\//i.test(path) ? MHWEB.vfs.resolveWebDavUrl(path) : '';
      if (directStreamUrl) {
        playSrc = directStreamUrl;
      } else {
        var file = await MHWEB.vfs.resolveFile(path, true);
        if (seq !== this._openSeq) return { ok: false, canceled: true };
        if (!file) {
          this.state.error = '找不到该视频文件（可能需要重新授权本地目录）';
          this.state.phase = 'error';
          this.state.alive = false;
          return { ok: false, error: this.state.error };
        }
        this.objectUrl = URL.createObjectURL(file);
        playSrc = this.objectUrl;
      }

      // Auto-register sidecar ASS/SRT/VTT subtitles (loose files & ZIP subtitle packs)
      var sidecars = MHWEB.vfs.findAnimeSidecarSubs(path);
      var vidBase = path.split('/').pop() || '';
      var stem = vidBase.replace(/\.[^.]+$/, '').toLowerCase();
      var epNumOf = function (n) {
        var m = String(n || '').match(/(?:^|[\s_\-[【(（.])(?:ep?|第)?\s*0*(\d{1,3})(?=[v\d.\s_\-\]】)）.]|$)/i);
        return m ? Number(m[1]) : 0;
      };
      var vidEp = epNumOf(vidBase);
      var bestSubId = null;
      var bestScore = -1;

      // Also discover embedded MKV ASS/SSA/SRT tracks in milliseconds (header-only parse)
      var mkvInfo = null;
      if (file && /\.mkv$/i.test(vidBase) && MHWEB.ass && typeof MHWEB.ass.parseMkvTracks === 'function') {
        try {
          mkvInfo = await MHWEB.ass.parseMkvTracks(file);
        } catch (e) { mkvInfo = null; }
      }
      if (seq !== this._openSeq) return { ok: false, canceled: true };
      if (mkvInfo && mkvInfo.tracks && mkvInfo.tracks.length) {
        for (var mi = 0; mi < mkvInfo.tracks.length; mi += 1) {
          var mt = mkvInfo.tracks[mi];
          var mid = this.nextSubId++;
          var mTitle = mt.name || mt.lang || ('内嵌字幕 ' + (mi + 1));
          var mLow = (mTitle + ' ' + (mt.lang || '')).toLowerCase();
          var mScore = 50;
          if (/(?:jpsc|chs|sc|简体|简日|zh-hans|gb)/i.test(mLow)) mScore += 20;
          else if (/(?:jptc|cht|tc|繁体|繁日|zh-hant|big5|chi|zho)/i.test(mLow)) mScore += 10;
          if (/ass/i.test(mt.codecId)) mScore += 5;
          if (mScore > bestScore) {
            bestScore = mScore;
            bestSubId = mid;
          }
          this.subTracks.push({
            id: mid,
            title: mTitle + '（内嵌）',
            lang: mt.lang || '',
            parsed: mt.parsed,
          });
        }
      }

      for (var i = 0; i < sidecars.length; i += 1) {
        (function (sc, self) {
          var id = self.nextSubId++;
          var scLow = sc.name.toLowerCase();
          var score = 0;
          if (scLow.indexOf(stem) >= 0) score += 100;
          else if (vidEp > 0 && epNumOf(sc.name) === vidEp) score += 60;
          else if (sidecars.length === 1) score += 20;
          if (score > 0) {
            if (/(?:jpsc|chs|sc|简体|简日|zh-hans|gb)/i.test(scLow)) score += 15;
            else if (/(?:jptc|cht|tc|繁体|繁日|zh-hant|big5)/i.test(scLow)) score += 8;
            if (/\.ass$/i.test(scLow)) score += 5;
            if (score > bestScore) {
              bestScore = score;
              bestSubId = id;
            }
          }
          self.subTracks.push({
            id: id,
            title: sc.name,
            lang: '',
            parsed: null,
            loader: async function () {
              return MHWEB.vfs.readAnimeSubtitle(sc.path);
            },
          });
        })(sidecars[i], this);
      }
      this.rebuildTracks();
      if (bestSubId !== null) this.selectSubTrack(bestSubId).catch(function () { });

      // Stream embedded MKV subtitle cues in background (single pass for all tracks)
      if (mkvInfo && MHWEB.ass && typeof MHWEB.ass.streamMkvSubtitles === 'function') {
        var selfRef = this;
        MHWEB.ass.streamMkvSubtitles(file, mkvInfo, function () {
          if (seq !== selfRef._openSeq) return;
          if (selfRef.ass) {
            selfRef.ass.lastRenderKey = '';
            selfRef.ass.renderFrame(true);
          }
        }, function () {
          return seq !== selfRef._openSeq;
        }).catch(function () { });
      }
    }

    if (!playSrc) {
      this.state.error = '缺少播放地址';
      this.state.phase = 'error';
      this.state.alive = false;
      return { ok: false, error: this.state.error };
    }

    var v = this.video;
    this._canBoostAudio = playSrc.indexOf('blob:') === 0 || playSrc.indexOf('/api/proxy') === 0
      || (typeof root.location !== 'undefined' && playSrc.indexOf(root.location.origin + '/') === 0);
    if (!this._canBoostAudio && this._audioBound) {
      this.recreateVideo();
      v = this.video;
    }
    this.applyVolume(this.state.volume);
    v.muted = !!this.state.mute;
    v.playbackRate = this.state.speed || 1;
    this.applyAspect(this.state.aspect);

    var isHls = /\.m3u8(?:[?#]|$)|[?&](?:format|type)=m3u8/i.test(playSrc) || opts.hls === true;
    var proxyUrlFor = function (u) {
      return '/api/proxy?u=' + encodeURIComponent(u) + (opts.referer ? ('&r=' + encodeURIComponent(opts.referer)) : '');
    };
    this._fallbackProxyUrl = (kind === 'url' && !isHls && /^https?:\/\//i.test(playSrc))
      ? proxyUrlFor(playSrc)
      : '';
    this._usedProxyFallback = false;
    this._pendingStart = start;

    if (isHls) {
      var initHost = hostOfUrl(playSrc);
      var HlsCtor = await loadHlsJs();
      if (seq !== this._openSeq) return { ok: false, canceled: true };
      if (HlsCtor && HlsCtor.isSupported()) {
        var self = this;
        var startHls = function (useProxy) {
          if (seq !== self._openSeq) return;
          if (self.hls) {
            try { self.hls.destroy(); } catch (e) { }
            self.hls = null;
          }
          var hlsCfg = {
            enableWorker: true,
            lowLatencyMode: false,
            startLevel: -1,
            capLevelToPlayerSize: false,
            abrEwmaDefaultEstimate: 50000000,
            startFragPrefetch: true,
            maxBufferLength: 45,
            maxMaxBufferLength: 90,
            backBufferLength: 30,
            manifestLoadingTimeOut: useProxy ? 15000 : 4000,
            manifestLoadingMaxRetry: useProxy ? 2 : 0,
            levelLoadingTimeOut: useProxy ? 15000 : 4000,
            levelLoadingMaxRetry: useProxy ? 2 : 0,
            fragLoadingTimeOut: 25000,
            fragLoadingMaxRetry: 4,
          };
          if (useProxy) {
            var BaseLoader = HlsCtor.DefaultConfig.loader;
            hlsCfg.loader = function ProxyHlsLoader(config) {
              var inner = new BaseLoader(config);
              this.destroy = function () { inner.destroy(); };
              this.abort = function () { inner.abort(); };
              this.load = function (context, config2, callbacks) {
                var rawU = context && context.url ? String(context.url) : '';
                var isHttp = /^https?:\/\//i.test(rawU) && rawU.indexOf('/api/proxy') < 0;
                var h = isHttp ? hostOfUrl(rawU) : '';
                var isMediaFrag = isHttp && (
                  (context && (context.type === 'fragment' || context.frag))
                  || /\.(?:ts|m4s|mp4|aac|key)(\?|$)/i.test(rawU)
                );

                // Try direct CDN fetch for media fragments when host hasn't failed CORS,
                // avoiding slow overseas Cloudflare proxy hop for mainland China users.
                if (isMediaFrag && h && !proxyRequiredHosts.has(h)) {
                  var directCfg = Object.assign({}, config2, {
                    loadPolicy: config2 && config2.loadPolicy
                      ? Object.assign({}, config2.loadPolicy, { maxTimeToFirstByteMs: 4500 })
                      : undefined,
                    timeout: 5000,
                  });
                  var fallbackOnce = false;
                  var tryProxyFallback = function () {
                    if (fallbackOnce) return;
                    fallbackOnce = true;
                    proxyRequiredHosts.add(h);
                    var proxiedCtx = Object.assign({}, context, { url: proxyUrlFor(rawU) });
                    var wrappedCb = (callbacks && typeof callbacks.onSuccess === 'function')
                      ? Object.assign({}, callbacks, {
                        onSuccess: function (response, stats, ctx2, netDetails) {
                          if (response && typeof response === 'object') response.url = rawU;
                          return callbacks.onSuccess(response, stats, ctx2, netDetails);
                        },
                      })
                      : callbacks;
                    inner.load(proxiedCtx, config2, wrappedCb);
                  };
                  var probeCb = Object.assign({}, callbacks, {
                    onError: function () { tryProxyFallback(); },
                    onTimeout: function () { tryProxyFallback(); },
                  });
                  return inner.load(context, directCfg, probeCb);
                }

                var rewritten = isHttp;
                if (rewritten) {
                  context = Object.assign({}, context, { url: proxyUrlFor(rawU) });
                }
                var wrappedCb = (rewritten && callbacks && typeof callbacks.onSuccess === 'function')
                  ? Object.assign({}, callbacks, {
                    onSuccess: function (response, stats, ctx2, netDetails) {
                      if (response && typeof response === 'object') response.url = rawU;
                      return callbacks.onSuccess(response, stats, ctx2, netDetails);
                    },
                  })
                  : callbacks;
                return inner.load(context, config2, wrappedCb);
              };
            };
          }
          self.hls = new HlsCtor(hlsCfg);
          self.hls.loadSource(playSrc);
          self.hls.attachMedia(v);
          self.hls.on(HlsCtor.Events.MANIFEST_PARSED, function (_ev, data) {
            // Prefer the highest-resolution variant to match desktop mpv behavior instead of low-bitrate ABR startup
            var levels = (data && Array.isArray(data.levels)) ? data.levels : (self.hls && self.hls.levels);
            if (levels && levels.length > 1) {
              var bestIdx = 0;
              for (var li = 1; li < levels.length; li += 1) {
                var a = levels[li] || {};
                var b = levels[bestIdx] || {};
                var ah = Number(a.height) || 0;
                var bh = Number(b.height) || 0;
                if (ah > bh || (ah === bh && (Number(a.bitrate) || 0) > (Number(b.bitrate) || 0))) {
                  bestIdx = li;
                }
              }
              self.hls.autoLevelCapping = -1;
              self.hls.startLevel = bestIdx;
              self.hls.nextLevel = bestIdx;
              self.hls.currentLevel = bestIdx;
            }
            if (start > 0) try { v.currentTime = start; } catch (e) { }
            v.play().catch(function () { self.state.phase = 'paused'; });
          });
          self.hls.on(HlsCtor.Events.ERROR, function (_ev, data) {
            if (data && data.fatal) {
              if (!useProxy && data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
                var mh = hostOfUrl(playSrc);
                if (mh) proxyRequiredHosts.add(mh);
                startHls(true);
                return;
              }
              self.state.error = '在线流播放失败（' + (data.details || 'HLS 错误') + '），建议点右上角换源/换线路';
              self.state.phase = 'error';
              self.state.alive = false;
            }
          });
        };
        startHls(!!(initHost && proxyRequiredHosts.has(initHost)));
        return { ok: true };
      }
      if (initHost && (proxyRequiredHosts.has(initHost) || opts.referer) && playSrc.indexOf('/api/proxy') < 0) {
        playSrc = proxyUrlFor(playSrc);
      }
    }

    // Try direct CDN URL first (avoids slow Cloudflare proxy hop); falls back to /api/proxy on error
    v.referrerPolicy = 'no-referrer';
    v.src = playSrc;
    v.load();
    if (start > 0) {
      v.addEventListener('loadedmetadata', function onMeta() {
        v.removeEventListener('loadedmetadata', onMeta);
        try { v.currentTime = start; } catch (e) { }
      });
    }
    var selfPlay = this;
    v.play().catch(function () {
      selfPlay.state.phase = 'paused';
      selfPlay.state.paused = true;
    });
    return { ok: true };
  };

  /* 播放器控制指令、截图、字幕选择与状态查询 已拆到 surface-cmd.js，经共享上下文 C 挂回。 */
  var C = { WebPlayerSurface: WebPlayerSurface };
  Object.assign(C, window.MHSURFACE_CMD(C));

};
