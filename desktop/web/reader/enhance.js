/* ============================================================================
   阅读器自动画质增强（WebGL2 实时去 JPEG 块噪 + 护网点暗线锐化）
   ----------------------------------------------------------------------------
   - 纯函数（computeStats / paramsFor / cacheKey）可在 Node 单测直接 require；
   - enhanceBlob 在浏览器里用离屏 canvas + WebGL2 两遍渲染，任何失败都安静
     返回原始 Blob（不黑屏、不裂图）；
   - 强度全自动，没有滑块：只在这一张常量表里调参数。
   ============================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MHENHANCE = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* 自动档位阈值与强度：真机若太锐/太肉，只改这张表。 */
  var T = {
    STATS_WIDTH: 128,
    BLOCK_SAMPLE: 192,       /* 1:1 原尺寸块噪采样边长（8 的倍数） */
    MIN_SIDE: 320,
    EDGE_THRESHOLD: 28,
    EDGE_MIN: 0.012,
    BLOCK_MID: 1.2,
    BLOCK_HIGH: 1.35,
    DEBLOCK_MID: 0.3,
    DEBLOCK_HIGH: 0.55,
    SHARP_BASE: 0.25,
    SHARP_BONUS: 0.17,
    SHARP_MAX: 0.42,
    SHARP_LARGE_SCALE: 0.7,
    LARGE_SIDE: 900,
    MAX_CONCURRENT: 2,
    JPEG_QUALITY: 0.95,
    CACHE_SUFFIX: '|enh1'
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  /* 与 GLSL smoothstep 同语义（e0 < e1）。 */
  function smoothstep(e0, e1, x) {
    var t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /**
   * 暗线锐化门控（与 FRAG_SHARPEN 里的公式逐项对应，Node 单测直接验证）。
   * 输入为中心与四邻的亮度（0..1）。返回 0..1：
   *   edge = 中心与四邻的最大亮度差（强边缘）
   *   dark = 中心比四邻均值更暗
   *   lineRun = 方向连续性：横向（左右）或纵向（上下）两侧邻居都与中心亮度接近
   *             → 笔画沿该方向延伸；孤立高对比墨点四邻是亮背景，亮度差大，
   *             连续性趋 0 → 门控压低不锐化（网点墨点不被当暗线加深）。
   */
  function edgeLineGate(lc, ll, lr, lu, ld) {
    var contrast = Math.max(Math.max(Math.abs(ll - lc), Math.abs(lr - lc)),
                            Math.max(Math.abs(lu - lc), Math.abs(ld - lc)));
    var edge = smoothstep(0.16, 0.42, contrast);
    var lb = (ll + lr + lu + ld) * 0.25;
    var dark = smoothstep(0.03, 0.14, lb - lc);
    var simH = (1 - smoothstep(0.06, 0.20, Math.abs(lc - ll)))
             * (1 - smoothstep(0.06, 0.20, Math.abs(lc - lr)));
    var simV = (1 - smoothstep(0.06, 0.20, Math.abs(lc - lu)))
             * (1 - smoothstep(0.06, 0.20, Math.abs(lc - ld)));
    return edge * dark * Math.max(simH, simV);
  }

  /**
   * 8×8 块边界差值比：要求灰度数组与**原图 JPEG 像素网格对齐**
   * （x % 8 === 0 / y % 8 === 0 就是原图的块边界）。
   * 返回 ~1 表示无块噪，越大块噪越明显。
   */
  function blockScoreAtGrid(gray, w, h) {
    if (!gray || !(w > 0) || !(h > 0) || gray.length < w * h) return 1;
    var sumBH = 0, cntBH = 0, sumNH = 0, cntNH = 0;
    var y, x;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 1; x < w; x++) {
        var dh = Math.abs(gray[row + x] - gray[row + x - 1]);
        if (x % 8 === 0) { sumBH += dh; cntBH++; } else { sumNH += dh; cntNH++; }
      }
    }
    var sumBV = 0, cntBV = 0, sumNV = 0, cntNV = 0;
    for (y = 1; y < h; y++) {
      var rowV = y * w;
      var prevV = (y - 1) * w;
      for (x = 0; x < w; x++) {
        var dv = Math.abs(gray[rowV + x] - gray[prevV + x]);
        if (y % 8 === 0) { sumBV += dv; cntBV++; } else { sumNV += dv; cntNV++; }
      }
    }
    var bDiff = (sumBH + sumBV) / Math.max(1, cntBH + cntBV);
    var nDiff = (sumNH + sumNV) / Math.max(1, cntNH + cntNV);
    return (bDiff < 1e-6 && nDiff < 1e-6)
      ? 1.0
      : (bDiff / Math.max(nDiff, 1e-3));
  }

  /** 缩略灰度图的统计：8×8 块边界差值比、强边缘占比、平均亮度。 */
  function computeStats(gray, w, h) {
    var empty = { blockiness: 1, edgeRatio: 0, avgLum: 0 };
    if (!gray || !(w > 0) || !(h > 0) || gray.length < w * h) return empty;
    var blockiness = blockScoreAtGrid(gray, w, h);

    var y, x;
    var edges = 0, inside = 0, lum = 0;
    for (y = 1; y < h - 1; y++) {
      var r = y * w;
      for (x = 1; x < w - 1; x++) {
        var gx = Math.abs(gray[r + x + 1] - gray[r + x - 1]);
        var gy = Math.abs(gray[r + x + w] - gray[r + x - w]);
        if (gx + gy > T.EDGE_THRESHOLD) edges++;
        inside++;
        lum += gray[r + x];
      }
    }
    return {
      blockiness: blockiness,
      edgeRatio: inside ? edges / inside : 0,
      avgLum: inside ? lum / inside : 0
    };
  }

  /** 根据统计与原图尺寸给自动档位：0=不处理，1/2=增强级别。 */
  function paramsFor(stats, width, height) {
    var off = { level: 0, sharpen: 0, deblock: 0 };
    if (!stats || !(width >= T.MIN_SIDE) || !(height >= T.MIN_SIDE)) return off;
    var deblock = 0;
    if (stats.blockiness >= T.BLOCK_HIGH) deblock = T.DEBLOCK_HIGH;
    else if (stats.blockiness >= T.BLOCK_MID) deblock = T.DEBLOCK_MID;

    var sharpen = 0;
    if (stats.edgeRatio >= T.EDGE_MIN) {
      sharpen = T.SHARP_BASE + Math.min(T.SHARP_BONUS, (stats.edgeRatio - T.EDGE_MIN) * 0.8);
      if (deblock > 0) {
        /* 块噪本身会抬高 edgeRatio：有块噪时只保留很轻的锐化（宁轻勿重）。 */
        sharpen = Math.min(sharpen, deblock >= T.DEBLOCK_HIGH ? 0.1 : T.SHARP_BASE + 0.07);
      }
      if (Math.min(width, height) >= T.LARGE_SIDE) sharpen *= T.SHARP_LARGE_SCALE;
      sharpen = clamp(sharpen, 0, T.SHARP_MAX);
    }
    if (deblock === 0 && sharpen <= 0) return off;
    return {
      level: (deblock > 0 && sharpen > 0) ? 2 : 1,
      sharpen: sharpen,
      deblock: deblock
    };
  }

  /** 缓存键版本化：开启增强时追加 `|enh1`，与未增强的缓存项隔离。 */
  function cacheKey(baseKey, enabled) {
    if (!baseKey) return '';
    return enabled ? baseKey + T.CACHE_SUFFIX : baseKey;
  }

  /* ------------------------------ WebGL2 管线 ------------------------------ */

  var _available = null;      /* null=未探测；false=本次会话不再尝试 */
  var _glState = null;
  var _active = 0;
  var _queue = [];

  function isAvailable() {
    if (_available === false) return false;
    if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return false;
    return true;
  }

  function _resetForTest() {
    _available = null;
    _queue = [];
    _glState = null;
  }

  var VERT = [
    '#version 300 es',
    'out vec2 v_uv;',
    'void main() {',
    '  vec2 p = gl_VertexID == 0 ? vec2(-1.0, -1.0) : (gl_VertexID == 1 ? vec2(3.0, -1.0) : vec2(-1.0, 3.0));',
    '  v_uv = p * 0.5 + 0.5;',
    '  gl_Position = vec4(p, 0.0, 1.0);',
    '}'
  ].join('\n');

  /* Pass 1：8px 块边界附近、且梯度不强（不是真线条）才平滑；中灰平坦区极轻降噪。 */
  var FRAG_DEBLOCK = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 v_uv;',
    'out vec4 outColor;',
    'uniform sampler2D u_tex;',
    'uniform vec2 u_texel;',
    'uniform vec2 u_size;',
    'uniform float u_amt;',
    'float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }',
    'void main() {',
    '  vec4 src = texture(u_tex, v_uv);',
    '  vec3 c = src.rgb;',
    '  vec2 p = v_uv * u_size;',
    '  vec2 m = mod(p, 8.0);',
    '  float d = min(min(m.x, 8.0 - m.x), min(m.y, 8.0 - m.y));',
    '  vec3 l = texture(u_tex, v_uv - vec2(u_texel.x, 0.0)).rgb;',
    '  vec3 r = texture(u_tex, v_uv + vec2(u_texel.x, 0.0)).rgb;',
    '  vec3 u = texture(u_tex, v_uv + vec2(0.0, u_texel.y)).rgb;',
    '  vec3 dn = texture(u_tex, v_uv - vec2(0.0, u_texel.y)).rgb;',
    '  float g = abs(luma(r) - luma(l)) + abs(luma(u) - luma(dn));',
    '  float boundary = 1.0 - smoothstep(1.0, 1.8, d);',
    '  float safe = 1.0 - smoothstep(0.06, 0.16, g);',
    '  float wb = boundary * safe * u_amt * 0.65;',
    '  vec3 avg = (l + r + u + dn + c * 2.0) / 6.0;',
    '  float lc = luma(c);',
    '  float flatness = 1.0 - smoothstep(0.015, 0.05, abs(lc - luma(avg)));',
    '  float wf = flatness * u_amt * 0.12;',
    '  c = mix(c, avg, clamp(wb + wf, 0.0, 0.75));',
    '  outColor = vec4(c, src.a);',
    '}'
  ].join('\n');

  /* Pass 2：只对强边缘的暗线做轻量 unsharp；网点/中灰平坦区梯度门控为 0。 */
  var FRAG_SHARPEN = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 v_uv;',
    'out vec4 outColor;',
    'uniform sampler2D u_tex;',
    'uniform vec2 u_texel;',
    'uniform float u_amt;',
    'float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }',
    'void main() {',
    '  vec4 src = texture(u_tex, v_uv);',
    '  vec3 c = src.rgb;',
    '  vec3 l = texture(u_tex, v_uv - vec2(u_texel.x, 0.0)).rgb;',
    '  vec3 r = texture(u_tex, v_uv + vec2(u_texel.x, 0.0)).rgb;',
    '  vec3 u = texture(u_tex, v_uv + vec2(0.0, u_texel.y)).rgb;',
    '  vec3 dn = texture(u_tex, v_uv - vec2(0.0, u_texel.y)).rgb;',
    '  vec3 blur = (l + r + u + dn) * 0.25;',
    '  float lc = luma(c);',
    '  float ll = luma(l), lr = luma(r), lu = luma(u), ld = luma(dn);',
    '  float lb = (ll + lr + lu + ld) * 0.25;',
    '  float contrast = max(max(abs(ll - lc), abs(lr - lc)), max(abs(lu - lc), abs(ld - lc)));',
    '  float edge = smoothstep(0.16, 0.42, contrast);',
    '  float dark = smoothstep(0.03, 0.14, lb - lc);',
    /* 方向连续性：某条轴两侧邻居都与中心亮度接近 → 笔画沿该轴延伸。
       相邻像素亮度差过大说明是孤立点边界而非连续笔画，衰减锐化；
       网点墨点四邻都是亮背景 → sim≈0 → 不被硬点化。 */
    '  float simH = (1.0 - smoothstep(0.06, 0.20, abs(lc - ll))) * (1.0 - smoothstep(0.06, 0.20, abs(lc - lr)));',
    '  float simV = (1.0 - smoothstep(0.06, 0.20, abs(lc - lu))) * (1.0 - smoothstep(0.06, 0.20, abs(lc - ld)));',
    '  float lineRun = max(simH, simV);',
    '  float gate = edge * dark * lineRun;',
    '  vec3 sharp = c + (c - blur) * (u_amt * 1.15);',
    '  c = mix(c, clamp(sharp, 0.0, 1.0), gate);',
    '  outColor = vec4(c, src.a);',
    '}'
  ].join('\n');

  function _compile(gl, type, src) {
    var sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function _program(gl, frag) {
    var vs = _compile(gl, gl.VERTEX_SHADER, VERT);
    var fs = _compile(gl, gl.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return null;
    var p = gl.createProgram();
    if (!p) return null;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      gl.deleteProgram(p);
      return null;
    }
    return p;
  }

  function _initGL() {
    if (_glState) return _glState;
    try {
      var cv = document.createElement('canvas');
      var gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false });
      if (!gl) { _available = false; return null; }
      var pDeblock = _program(gl, FRAG_DEBLOCK);
      var pSharpen = _program(gl, FRAG_SHARPEN);
      if (!pDeblock || !pSharpen) { _available = false; return null; }
      var vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      var st = {
        canvas: cv, gl: gl, vao: vao,
        pDeblock: pDeblock, pSharpen: pSharpen,
        maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0,
        srcTex: null, tmpTex: null, outTex: null,
        fboTmp: null, fboOut: null,
        w: 0, h: 0,
        loc: {}
      };
      cv.addEventListener('webglcontextlost', function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        _available = false;
        _glState = null;
      }, false);
      _glState = st;
      _available = true;
      return st;
    } catch (e) {
      _available = false;
      return null;
    }
  }

  function _tex(gl, w, h) {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return t;
  }

  function _targets(st, w, h) {
    var gl = st.gl;
    if (st.w === w && st.h === h && st.tmpTex && st.outTex) return true;
    st.w = 0; st.h = 0;      /* 重建失败时别让旧尺寸假装可用 */
    if (st.srcTex) gl.deleteTexture(st.srcTex);
    if (st.tmpTex) gl.deleteTexture(st.tmpTex);
    if (st.outTex) gl.deleteTexture(st.outTex);
    if (st.fboTmp) gl.deleteFramebuffer(st.fboTmp);
    if (st.fboOut) gl.deleteFramebuffer(st.fboOut);
    st.srcTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, st.srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    st.tmpTex = _tex(gl, w, h);
    st.outTex = _tex(gl, w, h);
    st.fboTmp = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, st.fboTmp);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, st.tmpTex, 0);
    var okTmp = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    st.fboOut = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, st.fboOut);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, st.outTex, 0);
    var okOut = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!okTmp || !okOut) return false;
    st.w = w;
    st.h = h;
    return true;
  }

  function _loc(st, prog, name) {
    var key = prog + ':' + name;
    if (st.loc[key] === undefined) st.loc[key] = st.gl.getUniformLocation(prog, name);
    return st.loc[key];
  }

  function _draw(st, prog, srcTex, fbo, w, h, amt, withSize) {
    var gl = st.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(_loc(st, prog, 'u_tex'), 0);
    gl.uniform2f(_loc(st, prog, 'u_texel'), 1 / w, 1 / h);
    gl.uniform1f(_loc(st, prog, 'u_amt'), amt);
    if (withSize) gl.uniform2f(_loc(st, prog, 'u_size'), w, h);
    gl.bindVertexArray(st.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function _canvasToBlob(cv, type, quality) {
    return new Promise(function (resolve) {
      try {
        cv.toBlob(function (b) { resolve(b || null); }, type, quality);
      } catch (e) { resolve(null); }
    });
  }

  /* 1:1 原尺寸块噪采样：只裁一小块（默认 192×192），源区域与目标区域同尺寸
     不做缩放；裁剪起点 sx/sy 对齐到 8 的倍数，裁剪后 x % 8 === 0 就严格对应
     原图 JPEG 8×8 网格的块边界（128px 缩略图会把 8px 周期平均掉，测不准）。 */
  function _blockScore1to1(bmp) {
    var side = T.BLOCK_SAMPLE || 192;
    var bw = Math.floor(Math.min(side, bmp.width) / 8) * 8;
    var bh = Math.floor(Math.min(side, bmp.height) / 8) * 8;
    if (bw < 16 || bh < 16) return null;
    var sx = Math.floor((bmp.width - bw) / 2);
    var sy = Math.floor((bmp.height - bh) / 2);
    sx -= sx % 8;
    sy -= sy % 8;
    var cv = document.createElement('canvas');
    cv.width = bw;
    cv.height = bh;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bmp, sx, sy, bw, bh, 0, 0, bw, bh);
    var data = ctx.getImageData(0, 0, bw, bh).data;
    var gray = new Uint8Array(bw * bh);
    for (var i = 0, j = 0; i < gray.length; i++, j += 4) {
      gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    }
    return blockScoreAtGrid(gray, bw, bh);
  }

  function _analyze(bmp) {
    try {
      var sw = Math.min(T.STATS_WIDTH, bmp.width);
      var sh = Math.max(1, Math.round(bmp.height * sw / bmp.width));
      var cv = document.createElement('canvas');
      cv.width = sw;
      cv.height = sh;
      var ctx = cv.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bmp, 0, 0, sw, sh);
      var data = ctx.getImageData(0, 0, sw, sh).data;
      var gray = new Uint8Array(sw * sh);
      for (var i = 0, j = 0; i < gray.length; i++, j += 4) {
        gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
      }
      var stats = computeStats(gray, sw, sh);
      /* 亮度/边缘统计用缩略图；块噪改用原尺寸 1:1 网格对齐采样覆盖。 */
      var gridBlock = _blockScore1to1(bmp);
      if (gridBlock !== null) stats.blockiness = gridBlock;
      return stats;
    } catch (e) {
      return null;
    }
  }

  async function _run(blob, opts) {
    if (opts && opts.token && opts.token.cancelled) return blob;
    if (!isAvailable()) return blob;
    var bmp = null;
    try {
      bmp = await createImageBitmap(blob);
    } catch (e) {
      return blob;
    }
    try {
      if (opts && opts.token && opts.token.cancelled) return blob;
      if (!bmp || bmp.width < T.MIN_SIDE || bmp.height < T.MIN_SIDE) return blob;
      var st = _initGL();
      if (!st) return blob;
      if (!st.maxTex || bmp.width > st.maxTex || bmp.height > st.maxTex) return blob;
      var stats = _analyze(bmp);
      if (!stats) return blob;
      var prm = paramsFor(stats, bmp.width, bmp.height);
      if (prm.level === 0) return blob;

      var w = bmp.width, h = bmp.height;
      var gl = st.gl;
      if (!_targets(st, w, h)) return blob;
      gl.bindTexture(gl.TEXTURE_2D, st.srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);

      var finalSrc = st.srcTex;
      if (prm.deblock > 0) {
        _draw(st, st.pDeblock, st.srcTex, st.fboTmp, w, h, prm.deblock, true);
        finalSrc = st.tmpTex;
      }
      if (prm.sharpen > 0) {
        _draw(st, st.pSharpen, finalSrc, st.fboOut, w, h, prm.sharpen, false);
      } else {
        _draw(st, st.pSharpen, finalSrc, st.fboOut, w, h, 0, false);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, st.fboOut);
      if (gl.getError() !== gl.NO_ERROR) return blob;
      var px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (gl.getError() !== gl.NO_ERROR) return blob;

      var hasAlpha = false;
      for (var ai = 3; ai < px.length; ai += 4) {
        if (px[ai] < 250) { hasAlpha = true; break; }
      }
      var out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      /* 输出 canvas 的后备位图是 w*h*4 字节（2K~3K 图约 30~40MB）。
         toBlob 在调用瞬间已快照像素，等回调/异常返回后立刻把尺寸归零，
         让后备存储马上释放，不等 GC（多张图排队时不叠加内存峰值）。 */
      try {
        var ctx2 = out.getContext('2d');
        if (!ctx2) return blob;
        var img = new ImageData(new Uint8ClampedArray(px.buffer), w, h);
        ctx2.putImageData(img, 0, 0);
        var made = await _canvasToBlob(out, hasAlpha ? 'image/png' : 'image/jpeg', T.JPEG_QUALITY);
        return made || blob;
      } finally {
        out.width = 0;
        out.height = 0;
      }
    } catch (e) {
      return blob;
    } finally {
      if (bmp && typeof bmp.close === 'function') {
        try { bmp.close(); } catch (e) { }
      }
    }
  }

  function _pump() {
    while (_active < T.MAX_CONCURRENT && _queue.length) {
      var job = _queue.shift();
      if (job.token && job.token.cancelled) { job.resolve(null); continue; }
      _active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, function () { job.resolve(null); })
        .then(function () { _active--; _pump(); });
    }
  }

  function _enqueue(fn, token) {
    return new Promise(function (resolve) {
      _queue.push({ fn: fn, resolve: resolve, token: token || null });
      _pump();
    });
  }

  /** 主入口：返回增强后的 Blob；不需要增强或任何失败时返回原 blob。并发上限 2。 */
  async function enhanceBlob(blob, opts) {
    if (!blob || !opts || opts.enabled !== true) return blob;
    if (!isAvailable()) return blob;
    if (opts.token && opts.token.cancelled) return blob;
    var res = await _enqueue(function () { return _run(blob, opts); }, opts.token);
    return res || blob;
  }

  return {
    computeStats: computeStats,
    paramsFor: paramsFor,
    cacheKey: cacheKey,
    edgeLineGate: edgeLineGate,
    blockScoreAtGrid: blockScoreAtGrid,
    enhanceBlob: enhanceBlob,
    isAvailable: isAvailable,
    _resetForTest: _resetForTest,
    _T: T
  };
});
