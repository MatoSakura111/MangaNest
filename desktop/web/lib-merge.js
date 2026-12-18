/* ============================================================================
 漫画 · 同名合并（.4 新增）
   ----------------------------------------------------------------------------
   口径：
     「同名就只占一个栏目。哪怕里面的图本质不一样，只要名字一样就算同一本。」

   起因：同一本书在盘上常常有两种形态，各扫出一条，界面上一模一样的两格，
   状态还不一致（图集那格是绿勾，压缩包那格「没上传」）：
     · 图集目录   <漫画根目录>\GL\某作品
     · 压缩包     <漫画根目录>\GL\某作品.zip
   （后端 /api/library 对压缩包是**实时算**出来的，不落 library.json，所以两格都真实存在。）

   本模块只做两件事，别扩张：
     group(list)     按书名分组 → 每组留一个「代表条目」，同组其它形态挂在 rep._dupes
     altText(b)      同组某个形态的一行文案（图集 · 19 张 / RAR · 19 页），给视图拼 chip

   渲染 / 勾选 / 批量一条都不改：它们只看代表条目，SEL 的键就是代表条目的 id。

   选代表的优先级 —— 定的顺序「兼容 → 图集 → 画质 → 速度」：
     ① 兼容优先 / 图集优先：**图集形态永远赢归档包**。单张图片任何阅读器都能开；
        压缩包 / PDF 要靠后端现拆（/api/reader/arch），兼容面天然更窄。
     ② 画质：本地原图还在（localExists）加分 —— 能重跑、能换清晰度。
     ③ 速度：已经有 Telegraph 链接的加分（云端直接翻页，不用等整包）。
   同分保持**原扫描顺序**（先到的赢），保证每次渲染结果一致、不会来回跳。
   ============================================================================ */
'use strict';

var LIBMERGE = (function () {
  /** 这条扫描条目是不是归档包（压缩包 / PDF）。判据与 libMeta 的 m.isArchive 同源，
   *  但这里只有**原始** book 对象，所以按原始字段判（补扫条目只有 archiveFile+archiveExt）。 */
  function isArch(b) {
    if (!b) return false;
    return !!(b.archiveFile || b.archiveExt || b.rawArchive || b.archiveKind || b.archiveCount);
  }

  /** 书名归一：去首尾空白、合并连续空白、大小写不敏感。
   *  ⚠ 不去标点、不剥后缀 —— 的是「名字一样」，不是「看着像」。
   *    多剥一层（比如把 "[Chinese]" 去掉）就会把不同卷也并进来。 */
  function norm(title) {
    return String(title == null ? '' : title)
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /** 代表条目打分（越大越好）。各项的分值刻意拉开量级：
   *  图集 +10000 > 任何一条归档包的加分总和（100+50+40=190），
   *  所以「图集优先」是硬规则，不会被页数/链接数翻盘。 */
  function score(b) {
    var s = 0;
    if (!isArch(b)) s += 10000;                       // ① 图集（兼容面最宽）
    /* ② 封面取得到（硬规则，仅次于形态）
     *   「左下的漫画刷新好几次也出不了页面」——
     *   那本书在 R2 和 Telegram 各有一条，两条都是逐页书、页数一样，
     *   Telegram 那条因为多一个 telegra.ph 链接（+50）被选成代表，
     *   而它的封面走 workers.dev —— 国内 TCP 直接超时，卡片就是一块
     *   「封面加载不出来」，点进去读的也是那条（图同样取不回来）。
     *   走本机中转（/api/cloud/img，S3 端点）的封面国内能取，优先它。 */
    if (b.thumbRelay) s += 2000;
    if (b.localExists) s += 100;                      // ③ 本地原图还在
    if ((((b.pages || [])[0]) || {}).url) s += 50;    // ④ 云端已有阅读页
    var n = Number(b.totalImages || 0) || Number(b.archiveImages || 0) || 0;
    if (n > 0) s += Math.min(n, 40);                  // ⑤ 内容多（封顶，别让它压过形态）
    return s;
  }

  function pick(items) {
    var best = items[0], bestS = score(items[0]);
    for (var i = 1; i < items.length; i++) {
      var s = score(items[i]);
      if (s > bestS) { best = items[i]; bestS = s; }  // 严格大于 → 同分保持原顺序
    }
    return best;
  }

  /** 按书名分组，返回代表条目数组（顺序 = 各组第一次出现的顺序）。
   *  单条组原样返回；多条组的代表条目带 _dupes（同组全部形态，含自己）。 */
  function group(list) {
    var arr = list || [];
    var groups = [], byKey = Object.create(null);
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i];
      if (!b) continue;
      var k = norm(b.title);
      // 没书名的条目**各自成组**，绝不能被 norm 成空串后并成一大坨
      var g = (k ? byKey[k] : null);
      if (!g) {
        g = { items: [] };
        if (k) byKey[k] = g;
        groups.push(g);
      }
      g.items.push(b);
    }
    var out = [];
    for (var j = 0; j < groups.length; j++) {
      var items = groups[j].items;
      if (items.length < 2) {
        if (items[0]) items[0]._dupes = null;
        out.push(items[0]);
        continue;
      }
      var rep = pick(items);
      // 先清干净上一轮的残留（同一批对象会被反复分组），再只给代表挂
      for (var t = 0; t < items.length; t++) items[t]._dupes = null;
      rep._dupes = items.slice();
      out.push(rep);
    }
    return out;
  }

  /** 「同组的其它形态」（不含代表自己）—— 视图层要的就是这个。 */
  function others(rep) {
    var d = (rep && rep._dupes) || null;
    if (!d || d.length < 2) return [];
    return d.filter(function (x) { return x !== rep; });
  }

  /** 形态的一行文案：图集 · 19 张 / RAR · 19 页（与 archBadge 的口径一致：
   *  archiveImages 有值单位是「页」，否则退回 archiveCount 的「个文件」）。 */
  function altText(b) {
    b = b || {};
    if (!isArch(b)) {
      var n = Number(b.totalImages || 0) || 0;
      return n ? '图集 · ' + n + ' 张' : '图集';
    }
    var ext = String(b.archiveExt || b.archiveKind || '').toUpperCase() || '归档包';
    var m = Number(b.archiveImages != null ? b.archiveImages : b.archiveCount) || 0;
    return ext + (m ? ' · ' + m + ' ' + (b.archiveImages != null ? '页' : '个文件') : '');
  }

  return { isArch: isArch, norm: norm, score: score, group: group, others: others, altText: altText };
})();
