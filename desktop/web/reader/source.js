/* ---------------------------------------------------------------- 页源 */

/* ------------------------------------------------------------ PREFETCH_215 字节缓存
   服务端 /api/reader/* 没有 Cache-Control / ETag，
   每请求一次都重新从 zip/PDF 里取页。所以前端自己缓存**字节**：
   同源 /api/reader/* 用 fetch -> Blob -> createObjectURL，命中直接把 blobURL 当 src，
   翻回去这一页是 0 网络的；远端跨域（Telegraph）拿不到字节（CORS），改用 Image 预热。
   LRU 16 条（= 当前页 + 预取与回退余量）；readerClose 时全部 revoke（验收：blob 归零）。 */
var READER_BYTES_LRU = 16;   /* 预留页数上限，超出即 revoke 最远旧 blob；单条上限 64MB */
var READER_BYTES_MAX = 64 * 1024 * 1024;
var readerByteCache = { map: new Map(), sizes: new Map(), inflight: new Map(), order: [],
                        bytes: 0, hits: 0, miss: 0 };

/** 画质增强开关是否生效（默认关；WebGL2 不可用时安静退回原图）。 */
function readerEnhanceOn() {
  return !!(typeof readerPref !== 'undefined' && readerPref && readerPref.enhance
    && typeof window !== 'undefined' && window.MHENHANCE && window.MHENHANCE.isAvailable());
}

/** 有效缓存键：开启增强时追加算法版本后缀，与未增强缓存隔离。
    enhOverride 可选：调用方传入发起请求那一刻的开关快照，保证「按什么开关取图
    就写进什么开关算的桶」；不传时默认读当前 readerEnhanceOn()（其余调用签名不变）。 */
function readerCacheKey(p, enhOverride) {
  var k = readerPageKey(p);
  if (!k) return "";
  var enh = (enhOverride === undefined) ? readerEnhanceOn() : !!enhOverride;
  if (typeof window !== 'undefined' && window.MHENHANCE && window.MHENHANCE.cacheKey) {
    return window.MHENHANCE.cacheKey(k, enh);
  }
  return enh ? k + "|enh1" : k;
}

/* 稳定 key：**绝不能**用 readerSrc()（命中后它返回 blob: URL，key 会漂移）
：在线源用 p.ck（源给的页身份）—— 它的 url 带签名/时效，同一个位置
   两次打开是不同的地址，拿 url 当 key 会让缓存一次都命不中。 */
function readerPageKey(p) {
  if (!p) return "";
  if (p.ck) return "K:" + p.ck;
  if (p.local) return "L:" + p.local;
  if (p.arch) return "A:" + p.arch + "#" + p.idx;
  return "";
}

function readerSrcOrig(p) {
  if (!p) return "";
  if (p.local) {
    var u = "/api/reader/page?path=" + encodeURIComponent(p.local);
 /* ★ 带上「第几张 / 共几张」，后端据此**只缓存前面一段**
       （前 35%，至少 3 张）。不带的话后端见一页存一页，
       readcache 能涨到 61MB —— 「阅读页再次确认只存在
       每一本打开的前面一部分」。 */
    var n = (readerState.pages && readerState.pages.length) || 0;
    if (n) u += "&i=" + readerPageIndex(p) + "&n=" + n;
    return u;
  }
  if (p.arch) return "/api/reader/arch?path=" + encodeURIComponent(p.arch) +
                    "&idx=" + encodeURIComponent(p.idx);
  return p.url || "";
}

function readerSrc(p) {
  var k = readerCacheKey(p);
  if (k) {
    var hit = readerByteCache.map.get(k);
    if (hit) { readerByteCache.hits++; return hit; }
  }
  return readerSrcOrig(p);
}

function readerByteDrop(k) {
  var u = readerByteCache.map.get(k);
  if (!u) return;
  readerByteCache.map.delete(k);
  var sz = readerByteCache.sizes.get(k) || 0;
  readerByteCache.sizes.delete(k);
  readerByteCache.bytes = Math.max(0, readerByteCache.bytes - sz);
  var ix = readerByteCache.order.indexOf(k);
  if (ix >= 0) readerByteCache.order.splice(ix, 1);
  try { URL.revokeObjectURL(u); } catch (e) { }
}

/* 切换画质增强开关：另一套后缀（|enh1 vs 无后缀）的 blob 全部 revoke 出桶，
   避免增强前后两套大图同时常驻。**只在用户点开关那一刻调一次**：
   绝不放进 readerByteLoad 落地回调 —— 在途请求按发起时的开关快照入桶，
   落地即清会把刚回来的图误删（mid-flight 契约靠这个）。 */
function readerByteKeepSwitchBucket() {
  var enh = readerEnhanceOn();
  readerByteCache.order.slice().forEach(function (k) {
    if (/\|enh\d+$/.test(k) === enh) return;
    readerByteDrop(k);
  });
}

/* 本地散图 + 未开增强：不入 blob 桶，直接透传 HTTP 地址（peek 与 load 共用此判定） */
function readerBytePassThrough(p, enh) {
  if (enh === undefined) enh = readerEnhanceOn();
  return !!(p && p.local && !enh);
}

/* 同步命中探测：重建槽位（翻页收尾 readerTrackSettle → readerTrackFill）时，
   如果还走 readerByteLoad 的 Promise 链，新 <img> 会有一帧没有 src = 空白一闪，
   界面看到的就是"翻完页画面跳一下"。这里给一条同步快路径：命中直接返回 blobURL。 */
function readerCachePeek(p) {
  /* 本地散图 + 未开增强：本来就不入 blob 桶，直接同步给 HTTP 地址（无空帧） */
  if (readerBytePassThrough(p)) return readerSrcOrig(p);
  var k = readerCacheKey(p);
  if (!k) return "";
  var u = readerByteCache.map.get(k);
  if (!u) return "";
  readerByteCache.hits++;
  var oi = readerByteCache.order.indexOf(k);
  if (oi >= 0 && oi !== readerByteCache.order.length - 1) {
    readerByteCache.order.splice(oi, 1);
    readerByteCache.order.push(k);
  }
  return u;
}

function readerByteSweep() {
  var pages0 = readerState && readerState.pages;
  var cur0 = readerState && readerState.cur || 0;
  /* 预建 key → 首次出现页索引映射（复刻原循环「首次命中即 break」语义），
     避免淘汰循环内对每个候选都全量扫描 pages 的 O(缓存数×页数)。 */
  var keyIdx = null;
  if (pages0 && pages0.length && readerByteCache.order.length > 1) {
    keyIdx = Object.create(null);
    for (var pj = 0; pj < pages0.length; pj++) {
      var pk = readerCacheKey(pages0[pj]);
      if (pk && !(pk in keyIdx)) keyIdx[pk] = pj;
    }
  }
  while (readerByteCache.order.length > READER_BYTES_LRU || readerByteCache.bytes > READER_BYTES_MAX) {
    if (!readerByteCache.order.length) break;
    var pickIdx = 0;
    if (keyIdx) {
      var bestDist = -1;
      for (var i = 0; i < readerByteCache.order.length; i++) {
        var kCand = readerByteCache.order[i];
        /* 初始 Infinity：不匹配当前开关 key 的旧后缀缓存（切开关前的残留）
           视为最远，优先淘汰；原先把 0 当默认值会让它被当成「离当前页最近」留到最后。 */
        var dist = (kCand in keyIdx) ? Math.abs(keyIdx[kCand] - cur0) : Infinity;
        if (dist > bestDist) {
          bestDist = dist;
          pickIdx = i;
        }
      }
    }
    var k = readerByteCache.order.splice(pickIdx, 1)[0];
    var u = readerByteCache.map.get(k);
    var sz = readerByteCache.sizes.get(k) || 0;
    readerByteCache.sizes.delete(k);
    readerByteCache.bytes = Math.max(0, readerByteCache.bytes - sz);
    if (!u) continue;
    readerByteCache.map.delete(k);
    try { URL.revokeObjectURL(u); } catch (e) { }
  }
}

function readerByteClear() {
  readerByteCache.order.slice().forEach(function (k) { readerByteDrop(k); });
  readerByteCache.order.length = 0;
  readerByteCache.map.clear();
  readerByteCache.sizes.clear();
  readerByteCache.inflight.clear();
  readerByteCache.bytes = 0;
}

/* 远端图预热：跨域读不到字节，只能靠浏览器图片缓存（只发一次请求） */
function readerByteWarmImage(url) {
  return new Promise(function (resolve) {
    var im = new Image();
    im.decoding = "async";
    im.onload = function () { resolve(url); };
    im.onerror = function () { resolve(""); };
    im.src = url;
  });
}

/* ------------------------------------------------------------ 在线源页源
   本地书打开那一刻就知道每页的地址；在线源不一定：
     · 源要算签名 / 换 Referer（`resolve`，可能异步）；
     · ccc 那种整段加密的图，得在 JS 里解完再交给 <img>（`decrypt`）；
     · ehentai 靠上一页回的 nl 串下一页 —— 只能**串行**（readerState.serial）。
   这三件事都收在这里，别散到调用点去。 */
function readerResolve(p) {
  if (!p || typeof p.resolve !== "function") return Promise.resolve(p);
  return Promise.resolve().then(function () { return p.resolve(); })
    .then(function (v) {
      if (!v || !v.url) return p;
      /* 复制一份再改：页对象是 readerState.pages 里的元素，直接改会让"重试"
         永远拿到第一次的地址（签名过期后就再也刷不出来）。 */
      var q = {};
      for (var k in p) q[k] = p[k];
      q.url = v.url;
      if (v.headers) q.headers = v.headers;
      return q;
    })
    .catch(function () { return p; });
}

/* 串行链：nl 链的源（ehentai）必须按阅读顺序一页一页来。
   ⚠ 失败也要放行下一条 —— 断在一张坏图上，后面整章都不出来了。 */
var readerSerialChain = Promise.resolve();
function readerSerialRun(fn) {
  var r = readerSerialChain.then(fn, fn);
  readerSerialChain = r.then(function () { }, function () { });
  return r;
}

/* ---- 图片重排（jm 的防爬切块）------------------------------------
   禁漫天堂把每一页竖向切成 num 块再**倒序**存，源在 `onImageLoad` 里返回一段
   `modifyImage` 的 JS 字符串（VeneraNext 用自己的 Image 对象执行）。
   我们原来只认 url / headers / onResponse，`modifyImage` 直接丢了 —— 图能下回来，
   但拼法不对，阅读器里就是花的/错位的。「jm 最大的问题是
   阅读器内部图片加载」。

   算法（照源里那段抄的，别自己发挥）：
     blockSize = floor(h / num)，remainder = h % num；
     第 i 块 = [i*blockSize, i*blockSize + blockSize + (i 是最后一块 ? remainder : 0))；
     从最后一块开始，依次画到 y 递增的位置。
   ⚠ 只有 jm 用这套；别的源的 modifyImage 语义可能不同，所以只按 num 走这一种。 */
function readerReorder(blob, num) {
  if (!(num > 1) || typeof createImageBitmap !== "function") return Promise.resolve(blob);
  return createImageBitmap(blob).then(function (bmp) {
    var w = bmp.width, h = bmp.height;
    var blockSize = Math.floor(h / num);
    var rem = h % num;
    var cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    var ctx = cv.getContext("2d");
    var y = 0;
    for (var i = num - 1; i >= 0; i--) {
      var start = i * blockSize;
      var bh = blockSize + (i !== num - 1 ? 0 : rem);
      ctx.drawImage(bmp, 0, start, w, bh, 0, y, w, bh);
      y += bh;
    }
    if (bmp.close) { try { bmp.close(); } catch (e) { } }
    return new Promise(function (res) {
      try {
        cv.toBlob(function (b) { res(b || blob); }, "image/webp", 0.95);
      } catch (e) { res(blob); }
    });
  }).catch(function () { return blob; });
}

/* 解密后的字节要带对 MIME，否则 <img> 认不出来（AES 出来的就是裸 ArrayBuffer） */
function readerSniffMime(buf) {
  var b = buf && buf.byteLength ? new Uint8Array(buf, 0, Math.min(16, buf.byteLength)) : null;
  if (!b || b.length < 4) return "";
  if (b[0] === 0xFF && b[1] === 0xD8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return "image/webp";
  return "";
}

/*：给取图加超时。后端 /api/online_img 自己 timeout=25s，前端不设的话
   它挂多久这边就等多久 —— 期间那一格永远是空的（双页模式看起来就是"左边一大块
   空白、中间一个裂图图标"）。超时之后走失败占位，至少让人知道发生了什么。 */
var READER_FETCH_MS = 20000;

function readerFetch(url) {
  if (typeof AbortController !== "function") {
    return fetch(url, { cache: "default", credentials: "same-origin" });
  }
  var ac = new AbortController();
  var t = setTimeout(function () { try { ac.abort(); } catch (e) { } }, READER_FETCH_MS);
  return fetch(url, { cache: "default", credentials: "same-origin", signal: ac.signal })
    .then(function (r) { clearTimeout(t); return r; },
          function (e) { clearTimeout(t); throw e; });
}

/* 失败占位：**不要**把 im.src 设成空或原地址。
   空 src 会让浏览器去请求当前文档（拿回 HTML，解码失败 = 裂图）；
   原地址在在线源里是源站直链，没有 Referer 必然 403，也是裂图。
   给一张自带说明的 SVG，至少占住版式、看得出是"这张没取回来"。 */
var readerFailImg = "";

function readerFailSrc() {
  if (readerFailImg) return readerFailImg;
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200">'
    + '<rect width="800" height="1200" fill="#16191e"/>'
    + '<text x="400" y="586" text-anchor="middle" fill="#7c8896" font-size="26"'
    + ' font-family="Microsoft YaHei,sans-serif">这张取不回来</text>'
    + '<text x="400" y="626" text-anchor="middle" fill="#4d5763" font-size="17"'
    + ' font-family="Microsoft YaHei,sans-serif">源站抽风，点击重试</text>'
    + '</svg>';
  readerFailImg = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  return readerFailImg;
}

// Clears failed state and re-runs readerByteLoad(p) in place for a tapped rfail image.
function readerRetryPageImg(im, p) {
  if (!im || !p || im.dataset.retrying === "1") return;
  im.dataset.retrying = "1";
  im.dataset.pf = "";
  im.dataset.blobRetry = "";
  /* READ-04：点击重试前先把这页可能已毒化缓存的坏 blob 踢出桶，
     否则 readerByteLoad 还是命中同一个坏 blob，永远裂图。 */
  try { readerByteDrop(readerCacheKey(p)); } catch (e) { }
  im.classList.remove("rfail");
  im.classList.add("rpending");
  im.removeAttribute("title");
  im.style.cursor = "";
  im.dataset.pf = "1";
  var onFail = function () {
    im.dataset.retrying = "";
    if (!im.parentNode) return;
    im.classList.remove("rpending");
    im.classList.add("rfail");
    im.title = "点击重试";
    im.style.cursor = "pointer";
    im.src = readerFailSrc();
  };
  readerByteLoad(p).then(function (u) {
    if (!u) { onFail(); return; }
    im.dataset.retrying = "";
    if (!im.parentNode) return;
    im.classList.remove("rpending");
    im.src = u;
  }, onFail);
}

/* 取一页原始字节（已做 resolve / decrypt / reorder，不读全局 readerState、不叠画质增强）。
   opts: { serial, online, retries }；下载器直接复用这一条链拿原图。 */
function readerFetchPageBlob(p, opts) {
  opts = opts || {};
  var serial = !!opts.serial;
  var online = !!opts.online;
  var retries = (typeof opts.retries === "number") ? opts.retries : 0;
  var fetchOne = function () {
    return readerResolve(p).then(function (q) {
      var orig = readerSrcOrig(q);
      if (!orig) throw new Error("no url");
      return readerFetch(orig)
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.blob();
        })
        .then(function (blob) {
          var job = Promise.resolve(blob);
          if (typeof p.decrypt === "function") {
            job = job.then(function (b) { return b.arrayBuffer(); })
              .then(function (buf) { return p.decrypt(buf); })
              .then(function (out) {
                if (!out) return blob;
                if (out instanceof Blob) return out;      /* 解密函数自己给 Blob 也行 */
                return new Blob([out], { type: readerSniffMime(out) || blob.type });
              });
          }
          /* jm 的竖向切块倒序：先拿到字节再重排（见 readerReorder） */
          if (p.reorder > 1) {
            job = job.then(function (b) { return readerReorder(b, p.reorder); });
          }
          return job;
        });
    });
  };
  var attempt = function (left, waitMs) {
    var run = serial ? readerSerialRun(fetchOne) : fetchOne();
    return run.catch(function (e) {
      if (left <= 0 || !online) throw e;
      var prep = (typeof p.onFallback === "function")
        ? Promise.resolve().then(function () { return p.onFallback(); }).catch(function () {})
        : Promise.resolve();
      return prep
        .then(function () { return new Promise(function (res) { setTimeout(res, waitMs); }); })
        .then(function () { return attempt(left - 1, waitMs * 3); });
    });
  };
  return attempt(retries, 600);
}

/* 取一页字节：命中返回 blobURL；同 key 并发只发一次 */
function readerByteLoad(p) {
  /* 开关快照：本请求从发起那一刻起就按 enhNow 决定「增强与否」并算 key，
     途中用户切开关也不会把增强图写进原图桶（或反之）——取图与入桶一气呵成。 */
  var enhNow = readerEnhanceOn();
  var k = readerCacheKey(p, enhNow);
  /* 本地散图 + 未开增强：/api/reader/page 直接返回原图字节，且带 Cache-Control
     （private, max-age=600 / 86400），交给浏览器 HTTP 缓存最省 —— 不再 fetch 成
     blob 常驻 LRU（省一次网络 + 一份常驻内存）。开了增强仍走下面的 blob+enhance 链。 */
  if (readerBytePassThrough(p, enhNow)) return Promise.resolve(readerSrcOrig(p) || "");
  if (!k) {
    /* 没有缓存键：能 resolve 的先解析再预热，其余照旧交给浏览器图片缓存 */
    if (p && typeof p.resolve === "function") {
      return readerResolve(p).then(function (q) {
        var u = readerSrcOrig(q);
        return u ? readerByteWarmImage(u) : "";
      }).catch(function () { return ""; });
    }
    var orig0 = readerSrcOrig(p);
    return orig0 ? readerByteWarmImage(orig0) : Promise.resolve("");
  }
  var hit = readerByteCache.map.get(k);
  if (hit) {
    readerByteCache.hits++;
    /* LRU 触碰：命中的页挪回队尾，别让正在看的页被新预取的页挤掉 */
    var oi = readerByteCache.order.indexOf(k);
    if (oi >= 0 && oi !== readerByteCache.order.length - 1) {
      readerByteCache.order.splice(oi, 1);
      readerByteCache.order.push(k);
    }
    return Promise.resolve(hit);
  }
  var inf = readerByteCache.inflight.get(k);
  if (inf) return inf;
  readerByteCache.miss++;
  var pr;
  try {
    pr = readerFetchPageBlob(p, {
      serial: !!(readerState && readerState.serial),
      online: !!(readerState && readerState.online),
      retries: 1,
    })
      .then(function (blob) {
        /* 画质增强只在阅读器缓存入口叠加：下载器直接调 readerFetchPageBlob 拿原图。
           用发起时的 enhNow 快照（与 k 同一口径），不读中途可能已翻转的全局开关。 */
        if (enhNow && typeof window !== 'undefined' && window.MHENHANCE) {
          return window.MHENHANCE.enhanceBlob(blob, { enabled: true });
        }
        return blob;
      })
      .then(function (blob) {
        var u = URL.createObjectURL(blob);
        var sz = blob.size || 0;
        readerByteCache.map.set(k, u);
        readerByteCache.sizes.set(k, sz);
        readerByteCache.order.push(k);
        readerByteCache.bytes += sz;
        readerByteSweep();
        return u;
      })
      .catch(function () { return ""; })
      .then(function (v) { readerByteCache.inflight.delete(k); return v; });
  } catch (e) {
    return Promise.resolve("");
  }
  readerByteCache.inflight.set(k, pr);
  return pr;
}

