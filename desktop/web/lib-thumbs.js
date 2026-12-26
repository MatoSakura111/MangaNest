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
  var timer = null, seq = 0, bound = false, sweepGen = 0;

  /** 加缓存破坏参数：/api/thumb/12 → ?_r=1；/api/thumbfile?path=x → &_r=1。 */
  function bust(src, n) {
    var u = String(src || '');
    if (!u) return u;
    var sep = u.indexOf('?') >= 0 ? '&' : '?';
    return u + sep + '_r=' + n;
  }

  /** 这张图是不是真的没显示出来（null = 正常，不用管）。 */
  function broken(img) {
    if (!img || img.tagName !== 'IMG') return false;
    if (!img.getAttribute('src')) return false;
    return img.naturalWidth === 0;
  }

  /** 可见性用 offsetParent/isConnected 判定，不再逐图 getBoundingClientRect 强制同步布局。 */
  function near(img) {
    if (!img || !img.isConnected) return false;
    return img.offsetParent !== null;
  }

  function placeholder(img) {
    var ph = document.createElement('div');
    ph.className = 'thumbph imgfail';
    ph.textContent = '封面加载不出来';
    ph.title = (img.getAttribute('src') || '');
    if (img.parentNode) img.parentNode.replaceChild(ph, img);
  }

  /** 一遍扫描。round: 0/1 = 重试，2 = 重试后仍失败就换占位；每 5 轮全量扫描，同图最多重试 3 次。 */
  function sweep(box, round) {
    if (!box || !box.querySelectorAll) return 0;
    var gen = ++sweepGen;
    var full = gen % 5 === 0;
    var imgs = box.querySelectorAll('img[data-act="img"]');
    var hit = 0;
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      if (img.naturalWidth > 0) { img.__mhSeen = gen; continue; }
      if (!img.complete) continue;
      if (!full && img.__mhSeen && img.dataset.hretry !== '1') continue;
      if (!broken(img) || !near(img)) continue;
      img.__mhSeen = gen;
      /* 云端图（整包封面 / 逐页封面）多给两轮：它们都要先下原图 */
      var patience = /\/api\/cloud\/(thumb|img)/.test(img.getAttribute('src') || '') ? 4 : 2;
      if (round >= patience) {
        // 已经强制重试过一轮还是 0 像素 → 认输，换成看得见的占位
        if (img.dataset.hretry === '1') { placeholder(img); hit++; }
        continue;
      }
      if (img.dataset.hretry === '1') continue;
      if ((img.__mhRetry || 0) >= 3) continue; // 同图最多重试 3 次，避免重复下载与解码
      img.__mhRetry = (img.__mhRetry || 0) + 1;
      img.dataset.hretry = '1';
      img.loading = 'eager';                 // 摘掉懒加载：这是首帧卡住的主要原因
      img.src = bust(img.getAttribute('data-src') || img.getAttribute('src'), seq++);
      hit++;
    }
    return hit;
  }

  /** 停掉上一轮（每次重绘都调）。 */
  function stop() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  /** 渲染完调一次：重新排三次检查。box 一般是 #libContent。 */
  function watch(box) {
    stop();
    if (!box) return;
    if (!bound) {
      bound = true;
      // error 不冒泡，只能在容器上抓到（capture = true）
      box.addEventListener('error', function (ev) {
        var t = ev.target;
        if (!t || t.tagName !== 'IMG' || t.dataset.herrfixed === '1') return;
        t.dataset.herrfixed = '1';
        if ((t.__mhRetry || 0) >= 3) return; // 同图最多重试 3 次
        t.__mhRetry = (t.__mhRetry || 0) + 1;
        t.loading = 'eager';
        t.src = bust(t.getAttribute('src'), seq++);
      }, true);
    }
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

  return { watch: watch, stop: stop, sweep: sweep };
})();
