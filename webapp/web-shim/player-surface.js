/**
 * Native-parity HTML5 Video + ASS/SRT Subtitle + HLS Player Surface for MangaNest Web.
 *
 * Mounts directly behind the desktop player-dock (`player-dock.js`) transparent video hole
 * (`#mhWebPlayerSurface`, z-index 0 before `#bgLayer`), implementing the exact `mh_player_*`
 * host contract so every single player UI control, animation, OSD, context menu, drawer,
 * shortcut, and auto-hide bar works identically to the desktop libmpv player.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var HLS_LOCAL = '/web-shim/vendor/hls.min.js';
  var hlsLoadPromise = null;
  var proxyRequiredHosts = new Set();

  function hostOfUrl(u) {
    try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; }
  }

  function loadHlsJs() {
    if (typeof root.Hls !== 'undefined') return Promise.resolve(root.Hls);
    if (hlsLoadPromise) return hlsLoadPromise;
    hlsLoadPromise = new Promise(function (resolve) {
      if (typeof document === 'undefined') { resolve(null); return; }
      var s = document.createElement('script');
      s.src = HLS_LOCAL;
      s.async = true;
      s.onload = function () { resolve(root.Hls || null); };
      s.onerror = function () {
        hlsLoadPromise = null;
        if (s.parentNode) s.parentNode.removeChild(s);
        resolve(null);
      };
      document.head.appendChild(s);
    });
    return hlsLoadPromise;
  }

  function WebPlayerSurface() {
    this.el = null;
    this.video = null;
    this.canvas = null;
    this.ass = null;
    this.hls = null;
    this.audioCtx = null;
    this.gainNode = null;
    this.sourceNode = null;
    this.objectUrl = '';
    this.attached = false;
    this.visible = false;
    this.rect = { x: 0, y: 0, w: 0, h: 0, r: 0 };

    this.state = {
      ok: true,
      alive: false,
      phase: 'idle',      // idle | opening | loading | playing | paused | error
      playing: false,
      paused: true,
      buffering: false,
      ended: false,
      pos: 0,
      duration: 0,
      volume: 100,        // 0..200 (VOL_SCALE = 2, 100 = 1.0x gain)
      mute: false,
      speed: 1.0,
      holdBaseSpeed: 0,
      holdRate: 0,
      aspect: 'auto',
      title: '',
      path: '',
      kind: 'file',       // 'file' | 'url'
      width: 0,
      height: 0,
      videoWidth: 0,
      videoHeight: 0,
      videoAspect: 0,
      tracks: [],
      chapters: [],
      sid: 'no',
      aid: '1',
      subDelay: 0,
      subScale: 1,
      subPos: 100,
      frameMode: 'off',
      frameGen: false,
      superRes: false,
      srActive: false,
      tier: 'm',
      error: '',
    };
    this.subTracks = [];  // [{ id, title, lang, parsed, rawPath?, file? }]
    this.nextSubId = 1;
    this._openSeq = 0;
    this._canBoostAudio = false;
  }

  /* 播放器 DOM 构建、视频事件、音量与轨道管理 已拆到 surface-dom.js，经共享上下文 C 挂回。 */
  var C = { WebPlayerSurface: WebPlayerSurface, MHWEB: MHWEB, root: root, loadHlsJs: loadHlsJs };
  Object.assign(C, window.MHSURFACE_DOM(C));

  /* 播放器打开媒体、HLS/直链加载与字幕挂载 已拆到 surface-open.js，经共享上下文 C 挂回。 */
  var C = { WebPlayerSurface: WebPlayerSurface, MHWEB: MHWEB, root: root, hostOfUrl: hostOfUrl,
      loadHlsJs: loadHlsJs, proxyRequiredHosts: proxyRequiredHosts };
  Object.assign(C, window.MHSURFACE_OPEN(C));


  MHWEB.playerSurface = new WebPlayerSurface();
})(typeof globalThis !== 'undefined' ? globalThis : window);
