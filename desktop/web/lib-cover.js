/* ============================================================================
   漫画封面地址 —— 全项目唯一实现。
   从 lib-actions.js 抽出（原文件已超过 2000 行）；加载顺序必须在
   lib-actions.js 之前，动作表和卡片都靠它。
   ============================================================================ */
'use strict';

/* 书卡封面请求宽度（物理像素）的唯一来源：core/layout.js 的 applyThumbSize()
   按实际卡片宽度 × devicePixelRatio 写进 window.MH_THUMB_W；没有时用 300 兜底。
   按 180/240/300/360/420/480/560/640/720 九档向上取整，避免宽度抖动打爆缓存。
   书架在 125%/150% 系统缩放或大屏上会把 MH_THUMB_W 推到 420 以上 —— 档位上限放到 720，
   免得 280/420px 的图被放大显示，出现"微微发糊"。 */
var LIB_COVER_W_FALLBACK = 300;
var LIB_COVER_W_BUCKETS = [72, 96, 120, 144, 180, 240, 300, 360, 420, 480, 560, 640, 720];

/* 小尺寸封面固定档位（按位置缩略图尺寸，均已对齐 LIB_COVER_W_BUCKETS）： */
var LIB_W_ROW = 96;        /* 漫画/动画列表行 44×58 */
var LIB_W_CLOUD_ROW = 96;  /* 云端行 48×64 */
var LIB_W_DLM = 96;        /* 下载弹窗 30×40 */
var LIB_W_VOLTIP = 120;    /* 阅读器下一卷 40×54 */
var LIB_W_RECYCLE = 120;   /* 回收站行 60×80 */

/* 书架封面缩略图请求宽度：只对同源 /api/thumb* 追加 ?w=（后端 clamp 48..720）。
   这是"没有显式 w"时的兜底默认（280）；书卡走 libCoverThumbWidth() 按 dpr 自动升档到 720。
   列表行与网格卡共用这一份实现，全仓唯一（反补丁 Z4/Z6：不在 render.js / lib-view.js 里各存一份）。 */
var COVER_THUMB_W = 280;

/* 统一封面 <img> 工厂 —— 全项目唯一实现（书卡、列表行、云端卡/行、继续阅读/观看）。
   URL 统一过 coverThumbSrc(src, opts.w)，属性值统一过 escAttr 转义；
   opts.order 控制属性输出顺序，保证与既有模板逐字符一致。
   字段：cls / width / height / loading / decoding / alt(默认 '') / dataAct / onerror / w / order。 */
function coverImgHtml(src, opts) {
  opts = opts || {};
  var url = coverThumbSrc(src, opts.w);
  var vals = {
    'class': opts.cls,
    width: opts.width == null ? null : String(opts.width),
    height: opts.height == null ? null : String(opts.height),
    src: url,
    'data-src': url,
    loading: opts.loading,
    decoding: opts.decoding,
    alt: opts.alt == null ? '' : String(opts.alt),
    'data-act': opts.dataAct,
    onerror: opts.onerror,
  };
  var order = (opts.order || ['class', 'width', 'height', 'src', 'loading', 'decoding', 'alt', 'data-act', 'onerror']).slice();
  /* data-src 是离屏释放/回填的原始地址兜底，自定义 order 也必须输出（紧跟 src）。 */
  if (order.indexOf('data-src') < 0) {
    var srcAt = order.indexOf('src');
    order.splice(srcAt >= 0 ? srcAt + 1 : order.length, 0, 'data-src');
  }
  var out = '<img';
  for (var i = 0; i < order.length; i++) {
    var k = order[i];
    if (vals[k] == null) continue;
    out += ' ' + k + '="' + escAttr(vals[k]) + '"';
  }
  return out + '>';
}

function coverThumbSrc(u, w) {
  var s = u == null ? '' : String(u);
  if (s.indexOf('/api/thumb') !== 0) return s;
  var hasW = /[?&]w=/.test(s);
  var hasFit = /[?&]fit=cover(?:&|$)/.test(s);
  if (hasW && hasFit) return s;
  var out = s;
  if (!hasW) {
    var n = Number(w);
    var ww = (n > 0) ? Math.round(n) : COVER_THUMB_W;
    out += (out.indexOf('?') >= 0 ? '&' : '?') + 'w=' + ww;
  }
  if (!hasFit) out += (out.indexOf('?') >= 0 ? '&' : '?') + 'fit=cover';
  return out;
}

/** 给服务端缩略图 URL 选固定档位宽度：相邻几像素归到同一档，保证 URL 稳定命中缓存。
 *  书架卡片在 125%/150% 系统缩放或大屏上会要求 420px 以上，这里升到 480/560/640/720 档避免发糊。 */
function libCoverThumbWidth() {
  var w = (typeof window !== 'undefined' && window.MH_THUMB_W) ? Number(window.MH_THUMB_W) : 0;
  if (!(w > 0)) return LIB_COVER_W_FALLBACK;
  for (var i = 0; i < LIB_COVER_W_BUCKETS.length; i++) {
    if (w <= LIB_COVER_W_BUCKETS[i]) return LIB_COVER_W_BUCKETS[i];
  }
  return 720;
}

/** 通用向上取档：把物理宽度吸附到 >= w 的最小档位，夹在 72..720，非法输入回 72。 */
function snapUp(w, buckets) {
  var b = buckets || LIB_COVER_W_BUCKETS;
  var n = Number(w);
  if (!(n > 0)) return b[0];
  for (var i = 0; i < b.length; i++) {
    if (n <= b[i]) return b[i];
  }
  return b[b.length - 1];
}

/** 按位置缩略图尺寸：css 宽 × devicePixelRatio 后向上取档，夹在 72..720，不抛异常。 */
function libCoverFitWidth(cssW) {
  var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Number(window.devicePixelRatio) : 1;
  if (!(dpr > 0)) dpr = 1;
  var n = Number(cssW);
  if (!(n > 0)) n = 0;
  return snapUp(n * dpr, LIB_COVER_W_BUCKETS);
}

/** 一本书的封面地址 —— **全项目唯一实现**。
 *
 *  谁在用：漫画库网格卡、合集卡封面轮播、悬停浮层、上传页合集卡、阅读器「下一卷」。
 *  以前合集卡自己另写了一份（archiveFile ? thumbfile : thumbdir），云库的书因此
 *  恒 404：它们的 path 是虚拟路径 `cloud:/<库>/<书id>`，本机根本没有这个目录
 *  
 *
 *  ⚠ 分支顺序是语义，不是随手排的：
 *     local → 后端本地缩略图；cloud → 桶里的公开首图地址；
 *     pack  → 让后端从整包里现取首图（取一次就进 thumbs 缓存）；
 * 归档书 → /api/thumbfile 按路径现渲（.6：只要文件还在就不等预热标记）；
 * 目录书 → /api/thumbdir 按目录现取首图（.23：后端对没上传过的书
 *             thumbSource 给的就是 'none'，不接受 'none' 这类书永远等不到封面）。
 *
 *  @param {object} b  /api/library 的**原始**条目（不是 libMeta 的结果）
 *  @param {boolean} [containerBook] libMeta 已经算过的「整库/容器」结论，省一次全表比
 *  @param {number} [width] 可选请求宽度（物理像素），仅对服务端缩略图接口生效
 *  @returns {string} 空串 = 这本书确实没有封面（调用方给占位，别去猜地址）
 */
function libCoverUrl(b, containerBook, width) {
  b = b || {};
  var w = Number(width) || 0;
  var wq = 'fit=cover';
  if (w > 0) wq = 'w=' + Math.max(48, Math.min(720, Math.round(w))) + '&fit=cover';
  var thumbNone = b.thumbSource === 'none';
  var isArchBook = !!(b.archiveFile || b.archiveExt || b.rawArchive || b.archiveKind || b.archiveCount);
  var fileGone = (b.localExists === false);
  /* 三条闸门缺一不可（走 thumbdir 那条时）：
       · 排在 cover 分支**之后** —— 有远端封面的书继续用远端封面，不许被本地图顶掉；
       · !container（整库/容器条目）—— 它的 path 是分类目录本身，跟它要首图只会 404，
         而 lib-thumbs.js 重试三遍后会把 <img> 换成「封面加载不出来」，比占位还难看；
       · !b.cloudOnly —— 云书的 path 本地根本不存在。 */
  var container = (containerBook === undefined)
    ? (!isArchBook && (typeof LIBPURE !== 'undefined')
      && LIBPURE.isContainerBook(b, (typeof LIB !== 'undefined' && LIB.books) || []))
    : !!containerBook;

  if (b.thumbSource === 'local') return '/api/thumb/' + b.id + (wq ? '?' + wq : '');
  if (b.thumbSource === 'cloud' && b.thumb) return b.thumb;
  if (b.thumbSource === 'pack' && b.id) {
    return '/api/cloud/thumb?store=' + encodeURIComponent(b.store || '')
      + '&id=' + encodeURIComponent(b.id);
  }
  if (isArchBook && b.path && !fileGone) {
    return '/api/thumbfile?path=' + encodeURIComponent(b.path) + (wq ? '&' + wq : '');
  }
  if (b.thumbSource === 'arch' && b.path) {
    return '/api/thumbfile?path=' + encodeURIComponent(b.path) + (wq ? '&' + wq : '');
  }
  if (!thumbNone && b.cover) return b.cover;
  if (!isArchBook && !container && !b.cloudOnly
      && b.path && !fileGone
      && (!b.thumbSource || b.thumbSource === 'none')) {
    return '/api/thumbdir?path=' + encodeURIComponent(b.path) + (wq ? '&' + wq : '');
  }
  return '';
}

/** 封面失败占位 HTML —— 全项目唯一实现（漫画网格卡、动画失败占位共用同一套视觉语言）：
 *  线性图片图标 + 一句说明 + 可点重试。返回完整的 `<div class="mh-coverph">`。
 *  调用方接管 `.mh-coverph-retry` 的点击（重试加载），样式在 05c/07b 的原归属块。
 *  opts: { label, cls, title }  —— label 默认「封面加载不出来」，cls 追加语义类（如 imgfail）。 */
function coverPhHtml(opts) {
  opts = opts || {};
  var cls = 'mh-coverph' + (opts.cls ? (' ' + String(opts.cls)) : '');
  var label = opts.label == null ? '封面加载不出来' : String(opts.label);
  var titleAttr = opts.title ? (' title="' + escAttr(String(opts.title)) + '"') : '';
  return '<div class="' + escAttr(cls) + '"' + titleAttr + '>'
    + '<span class="mh-coverph-ico" aria-hidden="true">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" '
    + 'stroke-linecap="round" stroke-linejoin="round">'
    + '<rect x="3" y="3" width="18" height="18" rx="2"/>'
    + '<circle cx="8.5" cy="8.5" r="1.6"/>'
    + '<path d="M21 15.5l-4.5-4.5a2 2 0 0 0-2.8 0L6 18.5"/></svg>'
    + '</span>'
    + '<span class="mh-coverph-txt">' + escAttr(label) + '</span>'
    + '<button class="mh-coverph-retry" type="button">重试</button>'
    + '</div>';
}

/** 动画封面地址 —— 全项目唯一实现（桌面端）。
 *  封面 URL 有三种形态：远程 http(s) URL、本地预烤 `/prebaked/covers/...`、已拼好的代理地址。
 *  本地预烤路径直接同源返回；远程才走 `/api/anime/pic` 代理并带宽度。
 *  本地预烤封面按宽度选档（阈值与后端 `prebaked_by_name` 一致：s≤200 / m≤450 / 主档 800），
 *  小缩略图不再下 800px 大图；web-shim 的 prebakedTierPath 对已带档位目录的路径原样放行。
 *  ⚠ 禁止再手拼 `/api/anime/pic?u=`：把本地路径塞进 u 会被后端白名单 400。
 */
function mhAnimeCoverSrc(u, w) {
  u = String(u == null ? '' : u).trim();
  if (!u) return '';
  if (u.charAt(0) === '/') {
    if (u.indexOf('/prebaked/covers/') === 0
        && u.indexOf('/prebaked/covers/m/') !== 0 && u.indexOf('/prebaked/covers/s/') !== 0) {
      var name = u.slice('/prebaked/covers/'.length);
      var lw = Number(w) || 0;
      if (name && name.indexOf('/') < 0 && lw > 0) {
        if (lw <= 200) return '/prebaked/covers/s/' + name;
        if (lw <= 450) return '/prebaked/covers/m/' + name;
      }
    }
    return u;
  }
  var ww = Number(w) || 0;
  return '/api/anime/pic?u=' + encodeURIComponent(u) + (ww > 0 ? ('&w=' + ww) : '') + '&fit=cover';
}
