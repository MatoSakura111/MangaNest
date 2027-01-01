/* ============================================================================
 漫画 · 封面自愈（.4 新增）
   ----------------------------------------------------------------------------
   bug
     「软件更新后第一次打开，进漫画 PDF 和压缩包不显示图片；
       点到详细列表再切回缩略图就正常了。」

   查证结论（见 _dbg 探针 / 后端直测）：**不是后端的问题**。
     · 重启进程后立刻打 /api/thumbfile，冷态 5ms 就返回 200（RAR 92534 字节 / PDF 101508 字节）；
     · 每 700ms 轮询 /api/library 共 12 次，归档条目的 thumbSource 全程稳定是 'arch'，
       从不退化成 'none'；
     · 无头 Chromium 里三种时机（刚加载 / 滚到底 / list→thumb 往返）都复现不出来。
   所以病根在前端的**首帧加载时序**：卡片是 innerHTML 整块插进去的，图片带着
   loading="lazy"；首帧这段正好在启动遮罩里（body.booting → main>section 是
   visibility:hidden），懒加载的触发器错过第一次布局，之后没有滚动/尺寸变化就不再
   重试，图片就一直空着。切一次视图会**重建 img 节点**，于是全部重来一遍 —— 好。

   修法不猜根因，只做结果保证（与根因无关，都是两条）：
     ① 渲染后看门狗：在 t+600ms / t+1600ms / t+3500ms 各扫一遍本框里的封面，
        凡是**在视口里**却还没有像素的，强制 loading='eager' 并带缓存破坏重设 src；
        第三遍还不行就换成一块占位（「封面加载不出来」），不让它一直空白。
     ② error 捕获：<img> 的 error 不冒泡，所以在容器上用 capture 兜一次，
        第一次失败自动重试一次（后端偶发 5xx / 连接被占满时能自愈）。
   ⚠ 只处理**视口内**的图：视口外的本来就该由懒加载推迟，一律重试会把 500 本的库
     变成 500 个并发请求。
   ============================================================================
   .5 缓存穿透收敛（不牺牲成功率）：
     · 服务端 200 缩略图带 `Cache-Control: no-cache`（每次重验），失败是 404 JSON
       且**不带** Cache-Control / Last-Modified（不进 WebView2 缓存）。`_r=` 仍留着：
       失败重试时要绕开同一 URL 可能被缓存的旧 200/半成品，但**不必全局自增**：
       改成每张图自己的重试序号 1..3，每图最多 3 个 URL（原来一屏 34 张一起重试
       就是 34 个永不重复的 URL，全部穿透缓存）。
     · 同一 pass 的重设 src 分批错峰（每批 7 张、批间 160ms，34 张约 640ms），
       削平瞬时磁盘/网络峰值；stop()/新一轮 watch() 会清掉所有挂起批次的 timer
       stop()（离开页面）彻底作废挂起批次，频繁重渲染的 watch() 则把没发出的图无损
        带进新一轮优先发出；「失败」只在 apply() 真正赋 src 时才记，排队没轮到的图
        绝不因 patience 轮次被换成占位。
     · `naturalWidth > 0` 的健康图（含 complete）在任何 sweep（含每第 5 轮全量扫）
       都绝不重设 src；应用到一半时已经自己加载出来的图也会被跳过。
   ============================================================================ */

'use strict';

var LIBTHUMB = (function () {
 /*：多给一轮到 12 秒 —— 云端整包书（PDF/zip）的封面要先把包取回缓存
     才能渲第一页，冷的一次能到几十秒，3.5 秒就判"加载不出来"是假话。
     只对 /api/cloud/thumb 这张地址放宽（见 sweep 里的 patience），别的封面照旧。 */
 /*：最后一档给到 30 秒。云端封面（/api/cloud/img?t=1）第一次要下 600 KB
     原图再压 webp，一屏 34 本在裸连下要几十秒 —— 12 秒就换「封面加载不出来」
     是假话（「启动的时候三分之一出不来」）。压好的 webp 会落盘，
     第二次进书架是纯读文件。 */
  var PASSES = [600, 1600, 3500, 12000, 30000];
  /* 单 pass 突发上限：一屏 34 张同时重设 src 会把 WebView2 磁盘缓存全打穿，
     服务端集中读图，瞬时 IO 冲上百 MB/s。7 张/批、160ms 间隔 → 34 张约 640ms
     发完，肉眼无感，峰值削到 1/5。 */
  var BATCH = 7, GAP = 160, MAX_RETRY = 3;
  var timer = null, bound = false, sweepGen = 0;
  /* MEM-04：离屏封面释放（IntersectionObserver，上下各留半屏缓冲；离屏只清 src，回视口按 data-src 回填）。 */
  var RELEASE_MARGIN = '50% 0px', NEAR_MARGIN = 80;
  var releaseIO = null, releaseBoxes = [];
  var timers = [];        // 所有挂起的分批 timer
  var pending = [];       // 已入选、还没重设 src 的图（等下一批）
  var burstGen = 0;       // 每次 stop()/watch() 递增，旧分批链看到就自杀

  /** 加缓存破坏参数：/api/thumb/12 → ?_r=1；/api/thumbfile?path=x → &_r=1。
      n 是**这张图自己的**重试序号（1..3，有界），不是全局自增；
      旧 src 上已有的 _r= 先剥掉，避免 &_r=2&_r=3 越堆越长。 */
  function bust(src, n) {
    var u = String(src || '');
    if (!u) return u;
    u = u.replace(/([?&])_r=\d+/g, '').replace(/[?&]$/, '');
    var sep = u.indexOf('?') >= 0 ? '&' : '?';
    return u + sep + '_r=' + n;
  }

  /** 这张图是不是真的没显示出来（null = 正常，不用管）。 */
  function broken(img) {
    if (!img || img.tagName !== 'IMG') return false;
    if (!img.getAttribute('src')) return false;
    return img.naturalWidth === 0;
  }

  /** 真实视口判定：isConnected + 非隐藏(offsetParent) + getBoundingClientRect 落在视口适度缓冲内。 */
  function near(img) {
    if (!img || !img.isConnected || img.offsetParent === null) return false;
    if (typeof img.getBoundingClientRect !== 'function') return true;
    var r = img.getBoundingClientRect();
    if (!r) return false;
    var vh = 0, vw = 0;
    if (typeof window !== 'undefined') {
      vh = Number(window.innerHeight) || 0;
      vw = Number(window.innerWidth) || 0;
    }
    if (!(vh > 0)) return true;                              /* 无视口信息时退化为旧判定，不误杀 */
    if (r.bottom < -NEAR_MARGIN || r.top > vh + NEAR_MARGIN) return false;
    return !(vw > 0) || (r.right >= -NEAR_MARGIN && r.left <= vw + NEAR_MARGIN);
  }

  /** 离屏释放：保存当前 src 到独立的 data-rel-src，清空 src 释放解码位图。
      已有 data-rel-src 时保留原始地址不覆盖；绝不覆盖渲染器设置的 data-src。 */
  function releaseOne(img) {
    if (!img || img.tagName !== 'IMG' || !img.getAttribute) return false;
    var cur = img.getAttribute('src');
    if (!cur) return false;
    if (!img.getAttribute('data-rel-src') && img.setAttribute) img.setAttribute('data-rel-src', cur);
    if (img.getAttribute('width') && img.getAttribute('data-w') == null && img.setAttribute) {
      img.setAttribute('data-w', img.getAttribute('width'));
    }
    if (img.getAttribute('height') && img.getAttribute('data-h') == null && img.setAttribute) {
      img.setAttribute('data-h', img.getAttribute('height'));
    }
    if (img.removeAttribute) img.removeAttribute('src');
    else if (img.setAttribute) img.setAttribute('src', '');
    else img.src = '';
    /* 释放后位图已摘，骨架 shimmer 必须停（否则无 src 永远等不到 load，动画常驻刷帧） */
    if (img.classList && img.classList.contains('skel')) img.classList.add('skeldone');
    return true;
  }

  /* 网页版 boot-images 会把 getAttribute('src') 兜底成 dataset.mhVsrc（即使真实 src 已被释放清空），
     判断 src 是否真实存在必须看原始属性，否则切回页面时 restoreOne 误判为「还在」而拒绝回填。 */
  function hasSrcAttr(img) {
    if (!img) return false;
    if (typeof img.hasAttribute === 'function' && !img.hasAttribute('src')) return false;
    return !!(img.getAttribute && img.getAttribute('src'));
  }

  /** 回填：优先 data-rel-src 再回退 data-src；恢复后保留 data-rel-src，支持多次释放/恢复循环。 */
  function restoreOne(img) {
    if (!img || img.tagName !== 'IMG' || !img.getAttribute) return false;
    if (hasSrcAttr(img)) return false;
    var saved = img.getAttribute('data-rel-src') || img.getAttribute('data-src');
    if (!saved) return false;
    /* 恢复加载期间重新启用骨架 shimmer；load / error 后由 document 捕获回调补 skeldone */
    if (img.classList) img.classList.remove('skeldone');
    img.loading = 'eager';
    if (img.setAttribute) img.setAttribute('src', saved);
    img.src = saved;
    return true;
  }

  /** 仅在明确整体停止（stop / 空库退出）时断开唯一观察器并清空容器登记。 */
  function stopRelease() {
    if (releaseIO && releaseIO.disconnect) releaseIO.disconnect();
    for (var i = 0; i < releaseBoxes.length; i++) {
      var list = releaseBoxes[i].imgs || [];
      for (var j = 0; j < list.length; j++) if (list[j]) list[j].__mhRelObs = null;
    }
    releaseIO = null;
    releaseBoxes = [];
  }

  /** 全局唯一 IntersectionObserver + 多容器登记：新容器只 observe 新增 img，旧容器保持有效。 */
  function wireRelease(box) {
    if (typeof IntersectionObserver !== 'function' || !box || !box.querySelectorAll) return;
    var imgs = box.querySelectorAll('img[data-act="img"], .anicell img, .librow .librthumb img');
    var covers = box.querySelectorAll('img.rrcov');
    if (!releaseIO) {
      releaseIO = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i], img = e && e.target;
          if (!img || img.isConnected === false) continue;
          if (e.isIntersecting) restoreOne(img);
          else releaseOne(img);
        }
      }, { root: null, rootMargin: RELEASE_MARGIN });
    }
    var rec = null;
    for (var r = 0; r < releaseBoxes.length; r++) {
      if (releaseBoxes[r].box === box) { rec = releaseBoxes[r]; break; }
    }
    if (!rec) { rec = { box: box, imgs: [] }; releaseBoxes.push(rec); }
    /* 重渲会换掉卡片节点：清掉已脱离 DOM 的旧引用，避免数组把 detached 子树留住 */
    if (rec.imgs.length) {
      var kept = [];
      for (var k = 0; k < rec.imgs.length; k++) {
        var old = rec.imgs[k];
        if (!old) continue;
        if (old.isConnected === false) { if (old.__mhRelObs === releaseIO) old.__mhRelObs = null; continue; }
        kept.push(old);
      }
      rec.imgs = kept;
    }
    for (var j = 0; j < imgs.length; j++) {
      var im = imgs[j];
      if (!im || !releaseIO.observe) continue;
      if (im.__mhRelObs === releaseIO) continue;
      im.__mhRelObs = releaseIO;
      rec.imgs.push(im);
      releaseIO.observe(im);
    }
    for (var c = 0; c < covers.length; c++) {
      var cv = covers[c];
      if (!cv || !releaseIO.observe) continue;
      if (cv.__mhRelObs === releaseIO) continue;
      cv.__mhRelObs = releaseIO;
      rec.imgs.push(cv);
      releaseIO.observe(cv);
    }
  }

  function placeholder(img) {
    var src = img.getAttribute('data-src') || img.getAttribute('src') || '';
    var tmp = document.createElement('div');
    tmp.innerHTML = (typeof coverPhHtml === 'function')
      ? coverPhHtml({ cls: 'imgfail', title: src })
      : '<div class="mh-coverph imgfail"><span class="mh-coverph-txt">封面加载不出来</span></div>';
    var ph = tmp.firstElementChild;
    if (!ph) return;
    var retry = ph.querySelector('.mh-coverph-retry');
    if (retry) {
      retry.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        if (ev && ev.preventDefault) ev.preventDefault();
        /* 用一张全新 img 重试（绕过已判死的节点），重新纳入自愈看门狗 */
        var again = document.createElement('img');
        again.className = img.className || 'skel';
        again.setAttribute('width', '300');
        again.setAttribute('height', '400');
        again.setAttribute('loading', 'eager');
        again.setAttribute('decoding', 'async');
        again.setAttribute('alt', '');
        again.setAttribute('data-act', 'img');
        again.setAttribute('data-src', src);
        again.dataset.hretry = '';
        again.__mhRetry = 0;
        again.src = bust(src, 1);
        if (ph.parentNode) ph.parentNode.replaceChild(again, ph);
        var wrap = (again.closest && (again.closest('.thumbgrid') || again.closest('.librows')))
          || (typeof document !== 'undefined' ? document.getElementById('libContent') : null);
        if (wrap) { try { wireRelease(wrap); } catch (e) {} watch(wrap); }
      };
    }
    if (img.parentNode) img.parentNode.replaceChild(ph, img);
  }

  /** 真正重设 src。出批前再看一眼：排队这会儿已经自己加载出像素的健康图绝不动。 */
  function apply(img) {
    if (!img || img.tagName !== 'IMG' || !img.isConnected) return false;
    if (img.naturalWidth > 0) return false;                 // 健康图零打扰
    if (!img.getAttribute('src')) return false;
    /* 只有**真的把请求发出去**（这里赋 src）才记一次重试：排队等泵、还没轮到
       的图不算失败，绝不能被 sweep 的 patience 判定当成「重试过了还不行」。 */
    var n = Math.min((img.__mhRetry || 0) + 1, MAX_RETRY);
    img.__mhRetry = n;
    img.__mhSent = (img.__mhSent || 0) + 1;
    img.dataset.hretry = '1';
    img.loading = 'eager';                                  // 摘掉懒加载：首帧卡住的主因
    img.src = bust(img.getAttribute('data-src') || img.getAttribute('src'), n);
    return true;
  }

  /** 分批泵：首批立即发，其余按 GAP 链式错峰；stop() 后旧链自动作废。 */
  function pump() {
    if (!pending.length) return;
    var myGen = burstGen;
    var n = 0;
    while (pending.length && n < BATCH) {
      n++;
      var q = pending.shift();
      if (q) q.__mhQueued = false;                          // 已出批，允许再次入选
      apply(q);
    }
    if (!pending.length) return;
    timers.push(setTimeout(function () {
      if (myGen !== burstGen) return;                       // 旧链：新一轮 watch() 已重排
      pump();
    }, GAP));
  }

  /** 收一批待重试的图，交给分批泵。 */
  function enqueue(list) {
    var n = 0;
    for (var i = 0; i < list.length; i++) {
      var im = list[i];
      if (!im || im.__mhQueued) continue;                   // 已在队列里等泵，不重复入队
      im.__mhQueued = true;
      pending.push(im);
      n++;
    }
    if (n) pump();                                          // 队列没进新图就别再续一条泵链
    return n;
  }

  /** 一遍扫描。round: 0/1 = 重试，2 = 重试后仍失败就换占位；每 5 轮全量扫描，同图最多重试 3 次。 */
  function sweep(box, round) {
    if (!box || !box.querySelectorAll) return 0;
    var gen = ++sweepGen;
    var full = gen % 5 === 0;
    var imgs = box.querySelectorAll('img[data-act="img"]');
    var batch = [], hit = 0;
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      /* 被离屏释放而清空 src 的可见图：直接从保存地址回填，别留在空 src。 */
      if (!hasSrcAttr(img) && near(img)
          && (img.getAttribute('data-rel-src') || img.getAttribute('data-src'))) {
        if (restoreOne(img)) { img.__mhSeen = gen; hit++; }
        continue;
      }
      /* 有像素就是健康的：任何 sweep（含 full 全量扫）都不许碰它的 src */
      if (img.naturalWidth > 0) { img.__mhSeen = gen; continue; }
      if (!img.complete) continue;
      if (!full && img.__mhSeen && img.dataset.hretry !== '1') continue;
      if (!broken(img) || !near(img)) continue;
      img.__mhSeen = gen;
      /* 云端图（整包封面 / 逐页封面）多给两轮：它们都要先下原图。
         网页版封面由浏览器本地解包/压缩，批量队列慢于桌面后端，不换「加载不出来」占位，
         等虚拟请求完成后直接出图。 */
      var webMode = typeof window !== 'undefined' && !!(window.MH_WEB || window.MHWEB);
      var patience = /\/api\/cloud\/(thumb|img)/.test(img.getAttribute('src') || '') ? 4 : (webMode ? 5 : 2);
      /* 还在 pending 队列里等泵的图：既不算失败（绝不换占位），也不重复入队。 */
      if (img.__mhQueued) continue;
      var sent = img.dataset.hretry === '1' && (img.__mhSent || 0) > 0;
      if (round >= patience) {
        // 只有**真的发出过重试请求**还是 0 像素才认输，换成看得见的占位
        if (sent) { placeholder(img); hit++; }
        continue;
      }
      if (img.dataset.hretry === '1') continue;             // 本 watch 轮已发出，等它自己出像素
      if ((img.__mhRetry || 0) >= MAX_RETRY) continue;      // 同图最多重试 3 次，避免重复下载与解码
      batch.push(img);
      hit++;
    }
    enqueue(batch);
    return hit;
  }

  /** 清掉挂起批次 + 看门狗。
      collect=false → 真正的 stop()（离开页面/彻底停止）：撤销队列标记并归还预算，
      不留任何下次复活的可能；collect=true → watch() 重启：没发出的图由调用方带走，
      仍留在队列里算数（不归还预算，因为它们本来就没发出去过）。 */
  function clearBurst(collect) {
    var keep = [];
    burstGen++;
    if (timer) { clearTimeout(timer); timer = null; }
    for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]);
    timers.length = 0;
    for (var j = 0; j < pending.length; j++) {
      var q = pending[j];
      if (!q) continue;
      if (collect) { keep.push(q); continue; }
      q.__mhQueued = false;                                 // 没发出去就不算一次重试
      if (q.dataset) q.dataset.hretry = '';
    }
    pending = [];
    return keep;
  }

  /** 彻底停掉（离开页面 / 卸载）：挂起批次一律作废，离屏观察器断开。 */
  function stop() { clearBurst(false); stopRelease(); }

  /** 渲染完调一次：重新排三次检查。box 一般是 #libContent。 */
  function watch(box) {
    /* 频繁重渲染（每 200~300ms 一次）时，还没轮到的 pending 不能丢：
       无损带进新一轮并立刻接上泵（不再白等 600ms），队列尾部的封面照样发得出去。 */
    var carry = clearBurst(true);
    if (!box) {
      stopRelease();
      for (var c = 0; c < carry.length; c++) if (carry[c]) carry[c].__mhQueued = false;
      return;
    }
    if (!bound) {
      bound = true;
      // error 不冒泡，只能在容器上抓到（capture = true）
      box.addEventListener('error', function (ev) {
        var t = ev.target;
        if (!t || t.tagName !== 'IMG' || t.dataset.herrfixed === '1') return;
        t.dataset.herrfixed = '1';
        if (t.__mhQueued) return;                           // 已排队等泵，不重复入队
        if ((t.__mhRetry || 0) >= MAX_RETRY) return;        // 同图最多重试 3 次
        enqueue([t]);                                        // 预算在 apply 真正发出时才记
      }, true);
    }
    if (carry.length) { pending = carry; pump(); }
    wireRelease(box);
    var i = 0;
    (function step() {
      if (i >= PASSES.length) { timer = null; return; }
      var round = i++;
      timer = setTimeout(function () {
        try { sweep(box, round); } catch (e) { /* 自愈失败不许影响主流程 */ }
        step();
      }, PASSES[Math.max(0, round)] - (round ? PASSES[round - 1] : 0));
    })();
  }

  return { watch: watch, stop: stop, sweep: sweep, bust: bust, wireRelease: wireRelease };
})();
