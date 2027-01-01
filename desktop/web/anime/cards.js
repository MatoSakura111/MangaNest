/** 动画库子模块：cards.js（从 anime.js 拆分）：卡片/列表渲染与重绘。 */
window.MHANIME_CARDS = function (AC) {
  'use strict';
  var body = AC.body, sum = AC.sum;

  /* 封面：本地内嵌/同目录 → Bangumi（后端按需去取，取到落盘）。
     拿不到 = 灰底闪烁骨架，不再摆番名首字（「动画开头的字摆在那贼难看」）。 */
  function scoreBadge(s) {
    var v = Number((s && s.score) || 0);
    if (!(v > 0)) return '';          // 拿不到就不给键，不编数字
    return '<em class="aniscore">BGM ' + v.toFixed(1) + '</em>';
  }

  /* 观看进度只返回卡片底部细线需要的百分比 + 悬浮文字。
     进度不再压在封面上——「封面黑渐变 + 红 BGM 胶囊太丑」。 */
  function progOf(s) {
    var ow = AC.getOnlineWatch(s && s.name);
    var owCount = Number((ow && ow.count) || 0);
    var total = Math.max(1, Number(s.count) || (s.eps || []).length || owCount || 0);
    if (s.online) {
      if (ow && Number(ow.ep) > 0) {
        var epN = Number(ow.ep);
        var pctOn = (ow.done && epN >= total) ? 100 : Math.min(100, (epN / total) * 100);
      
  return { pct: pctOn, label: '看到 ' + (ow.label || ('第 ' + epN + ' 集')) };
      }
      var m = /(?:E|第\s*)(\d+)/.exec(String(s.seenLabel || ''));
      if (!m) return null;
      var n = Number(m[1]);
      if (!(n > 0)) return null;
      return { pct: Math.min(100, n / total * 100), label: '看到 ' + s.seenLabel };
    }
    var seen = (AC.data() && AC.data().seen) || {};
    var idx = -1;
    (s.eps || []).forEach(function (e, i) { if (seen[e.path]) idx = i; });
    if (idx < 0) {
      if (ow && Number(ow.ep) > 0) {
        var epOn = Number(ow.ep);
        return { pct: Math.min(100, (epOn / total) * 100), label: '看到 ' + (ow.label || ('第 ' + epOn + ' 集')) };
      }
      return null;
    }
    return { pct: Math.min(100, (idx + 1) / total * 100), label: '看到 ' + AC.labelOf(s.eps[idx]) };
  }

  function nodeKeyOf(s) {
    if (s && s.dir) return 'd:' + s.dir;
    if (s && (s.sid || s.source)) return 'o:' + (s.source || '') + ':' + (s.sid || '');
    return 'n:' + String((s && s.name) || '');
  }

  /* 动画网格卡片估算 CSS 宽（默认 198，与漫画列宽理想值一致）；paintList 时按容器/列数更新。 */
  var _gridCardW = 198;
  var _GRID_IDEAL_W = 198;

  /** 动画网格卡片封面请求宽度：按实际卡片 CSS 宽 × DPR 向上取档（复用书库档位，上限 560
      与后端 /api/anime/cover clamp 560 对齐）。198 CSS px：1x→240，1.5x→300，2x→420，不超采。 */
  function animeGridCoverWidth(cardW, dpr) {
    var cw = Number(cardW);
    if (!(cw > 0)) cw = _GRID_IDEAL_W;
    var d = Number(dpr);
    if (!(d > 0)) d = 1;
    var target = Math.round(cw * d);
    if (target <= 0) target = 300;
    if (target >= 560) return 560;
    var winBuckets = (typeof window !== 'undefined') ? window.LIB_COVER_W_BUCKETS : null;
    var buckets = (winBuckets && winBuckets.length)
      ? winBuckets : [180, 240, 300, 360, 420, 480, 560];
    for (var i = 0; i < buckets.length; i++) {
      if (buckets[i] >= 560) return 560;
      if (target <= buckets[i]) return buckets[i];
    }
    return 560;
  }

  function localCoverUrlOf(s, w) {
    var first = s && s.eps && s.eps[0] ? s.eps[0].path : '';
    if (!s || (!s.dir && !first)) return '';
    return '/api/anime/cover?dir=' + encodeURIComponent(s.dir || '')
      + (first ? ('&path=' + encodeURIComponent(first)) : '') + '&w=' + (w || 320);
  }

  function coverOf(s) {
    var badge = scoreBadge(s);
    /* 本地卡（有本地 eps）始终走本地封面接口（目录封面→Bangumi 映射/搜索→首集内嵌），
       不用被合并进来的在线 cover 覆盖本地卡；纯在线卡用源站 cover 并在失败时回落本地目录封面。 */
    var hasLocal = !s.online && ((s.eps && s.eps.length > 0) || s.dir);
    var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    var gW = animeGridCoverWidth(_gridCardW, dpr);
    var localUrl = localCoverUrlOf(s, gW);
    var src = window.safeImgUrl(hasLocal
      ? localUrl
      : (s.cover ? mhAnimeCoverSrc(s.cover, gW) : localUrl));
    if (!src) return '<div class="anicov">' + badge + '</div>';
    var fbDir = (!hasLocal && s.dir) ? s.dir : '';
    /* 图失败了**不要 remove** —— 后台正在一部部补封面（anime.warm_covers），
       隔几秒再试就能拿到。以前一失败就 remove，界面看到的就是永久色块
       （他 2026-11-14 的原话：「无职转生这么热门的动画你都找不到封面？」）。 */
    return '<div class="anicov has-img">'
      + '<img src="' + escAttr(src) + '" data-src="' + escAttr(src) + '" width="300" height="400"'
      + ' data-w="' + gW + '"' + (fbDir ? ' data-fbdir="' + escAttr(fbDir) + '"' : '')
      + ' alt="" loading="lazy" decoding="async"'
      + ' onload="this.parentNode.classList.remove(\'fail\');this.parentNode.classList.add(\'ok\')"'
      + ' onerror="this.parentNode.classList.add(\'fail\');aniCoverRetry(this)">'

      + badge
      + '</div>';
  }

  function seenOf(s) {
    var ow = AC.getOnlineWatch(s && s.name);
    if (s.online) {
      if (ow && Number(ow.ep) > 0) return '看到 ' + (ow.label || ('第 ' + ow.ep + ' 集'));
      return s.seenLabel ? ('看到 ' + s.seenLabel) : '';
    }
    var seen = (AC.data() && AC.data().seen) || {};
    var hit = null;
    (s.eps || []).forEach(function (e) { if (seen[e.path]) hit = e; });
    if (hit) return '看到 ' + AC.labelOf(hit);
    return (ow && Number(ow.ep) > 0) ? ('看到 ' + (ow.label || ('第 ' + ow.ep + ' 集'))) : '';
  }

 /* ---- 下载中：任务已经建了番目录但还没有完整文件 ----
     「没下载…却显示已完成，也没有在动画页看到建立此动画的页面」。
     这类番在索引里是 0 集，卡片容易看起来像"空番"，所以单独给一句进度。 */
  function pendOf(s) { return (s && s.pending) || null; }
  function pendPct(p) {
    return Math.max(0, Math.min(100, Math.round((Number(p && p.progress) || 0) * 100)));
  }
  function pendLine(p, short) {
    if (!p) return '';
    var bits = ['下载中 ' + pendPct(p) + '%'];
    if (!short && p.speed) bits.push(fmtBytes(p.speed) + '/s');
    /* librqbit 不提供 swarm 明细（字段恒 0 = 未知），不写成「做种 0/0」误导人。 */
    if ((p.engine || '') !== 'librqbit') {
      bits.push('做种 ' + (p.seeds || 0) + '/' + (p.swarm || 0));
      if (!short && Number(p.availability) > 0) {
        bits.push('可用性 ' + Number(p.availability).toFixed(2));
      }
    }
    return bits.join(' · ');
  }

  /* ★ 卡片 = 漫画库那一套 `.thumbcell`：竖版缩略图 + 两行书名窗口 + 信息行。
     勾选圈用同一个 `.check.chk.cellchk`（左上角、20px、半透明深底）。 */
  /* 卡片内容签名：重扫时同 dir 的卡如果这些都没变，就**一个字节都不动**（见 paintList）。
     变了（多了一集 / 体积变了 / 番名解析不同）才替换那一张 —— 只闪一张，不闪整页。 */
  function cardSig(s) {
    var pr = progOf(s);
    var ci = AC.completionInfo(s);
    return [s.name, s.count, s.bytes, s.tag || '', s.score || 0,
      s.bgmEps || 0, s.bgmFinished ? 1 : 0, ci.done ? 'D1' : 'D0',
      s.online ? ('O:' + (s.cover || '') + ':' + (s.seenLabel || '')) : '',
      s.pending ? ('P:' + (s.pending.hash || '')) : '',
      pr ? ('V:' + Math.round(pr.pct)) : ''].join('|');
  }

  function cardOf(s) {
    var tag = s.tag ? '<em class="anitag" title="' + escAttr(s.tag) + '">' + esc(s.tag) + '</em>' : '';
    var pend = pendOf(s);
    var onlyPend = pend && !s.count;
 /*：只在线上看的那张卡**不加任何标记**（「纯在线这个标记不用标，
       都一样的功能罢了」）—— 只是没有体积，就别写「0 B」那一截。 */
    var meta = onlyPend
      ? '<span class="cnttail dlmeta">下载中 ' + pendPct(pend) + '% · ' + fmtBytes(s.bytes) + '</span>'
      : (s.online
        ? '<span class="cnttail"><i class="fmt">' + s.count + ' 集</i></span>'
        : '<span class="cnttail"><i class="fmt">' + s.count + ' 集 · </i>' + fmtBytes(s.bytes) + '</span>');
    /* BGM 分不再进信息行：它是封面左下角的小图标（scoreBadge）。 */
    return '<div class="thumbcell anicell' + (AC.SELSET[s.dir] ? ' sel' : '')
      + (onlyPend ? ' pendcell' : '')
      + '" data-dir="' + escAttr(s.dir) + '" data-nkey="' + escAttr(nodeKeyOf(s)) + '" data-csig="' + escAttr(cardSig(s)) + '"'
      + (onlyPend ? ' data-qbh="' + escAttr(pend.hash || '') + '"' : '')
      + ' aria-label="' + escAttr(s.name) + '">'
      + '<label class="check chk cellchk" title="选中这一部">'
      + '<input type="checkbox" data-asel' + (AC.SELSET[s.dir] ? ' checked' : '') + '><span></span></label>'
      + coverOf(s)
      + '<div class="tcname" title="' + escAttr(s.name) + '">' + esc(s.name) + '</div>'
      + '<div class="tcmeta">'
      + meta
      + tag
      + '</div>'
      /* 卡片遮罩与漫画库同款：主操作「立即播放」置顶，详情与更多作次级按钮。 */
      + '<div class="tchover">'
      + '<button type="button" class="primary" data-aniact="play" data-dir="' + escAttr(s.dir) + '">'
      + AC.iconText('play', '立即播放') + '</button>'
      + '<button type="button" data-aniact="detail" data-dir="' + escAttr(s.dir) + '">'
      + AC.iconText('eye', '查看') + '</button>'
      + '<button type="button" data-aniact="more" data-dir="' + escAttr(s.dir) + '">'
      + AC.iconText('more', '更多') + '</button>'
      + '</div>'
      + '</div>';
  }

  /** 排序：最近（按番最新一集的 mtime）/ 名称 / 集数 / BGM 评分 / 年份。
      方向由 AC.sortDir() 决定（默认自然方向），缺失值始终沉底，同值按 recent 降序兜底。 */
  function sortSeries(list) {
    var out = list.slice();
    var key = (typeof AC.sort === 'function') ? AC.sort() : 'recent';
    if (key !== 'name' && key !== 'count' && key !== 'score' && key !== 'year') key = 'recent';
    var dir = (typeof AC.sortDir === 'function') ? AC.sortDir() : (key === 'name' ? 'asc' : 'desc');
    if (dir !== 'asc' && dir !== 'desc') dir = (key === 'name' ? 'asc' : 'desc');
    var sign = dir === 'asc' ? 1 : -1;
    function rawVal(s, k) {
      s = s || {};
      if (k === 'name') return String(s.name || '');
      if (k === 'count') return Number(s.count) || 0;
      if (k === 'score') return Number(s.score) || 0;
      if (k === 'year') return Number(s.year) || 0;
      return Number(s.latest) || 0;
    }
    function isMissing(s, k) {
      if (k === 'name') return !String((s && s.name) || '').trim();
      return !(rawVal(s, k) > 0);
    }
    function recentTie(a, b) {
      return (Number(b && b.latest) || 0) - (Number(a && a.latest) || 0);
    }
    out.sort(function (a, b) {
      var am = isMissing(a, key), bm = isMissing(b, key);
      if (am && bm) return recentTie(a, b);
      if (am) return 1;
      if (bm) return -1;
      var d = key === 'name'
        ? String(rawVal(a, 'name')).localeCompare(String(rawVal(b, 'name')), 'zh')
        : rawVal(a, key) - rawVal(b, key);
      if (d) return d * sign;
      return recentTie(a, b);
    });
    return out;
  }

  /** 详细列表行 —— 结构照抄书库 `lib-view.js` 的 rowOf：
      `.librow` + `.rowchk` + `.librthumb` + `.librinfo > .librline`。
      这样字号、行高、悬停、选中态全部自动继承，不用写一条新样式。 */
  function rowOf(s) {
    var localUrl = localCoverUrlOf(s, 108);
    var hasLocal = !s.online && ((s.eps && s.eps.length > 0) || s.dir);
    var thumbSrc = window.safeImgUrl(hasLocal
      ? localUrl
      : (s.cover ? mhAnimeCoverSrc(s.cover, 108) : localUrl));
    var fallbackDir = (!hasLocal && s.dir) ? s.dir : '';
    var thumb = thumbSrc
      ? '<img class="skel" src="' + escAttr(thumbSrc) + '" data-src="' + escAttr(thumbSrc) + '"'
        + (fallbackDir ? ' data-fbdir="' + escAttr(fallbackDir) + '"' : '')
        + ' width="300" height="400" loading="lazy" decoding="async"'
        + ' onload="this.classList.add(\'skeldone\');this.parentNode.classList.remove(\'fail\');this.parentNode.classList.add(\'ok\')"'
        + ' onerror="aniCoverRetry(this);this.classList.add(\'skeldone\')" alt="">'
      : '<span class="thumbph"></span>';
    var tag = s.tag ? '<span class="tag" title="来源：' + escAttr(s.tag) + '">' + esc(s.tag) + '</span>' : '';
    var pend = pendOf(s);
    var onlyPend = pend && !s.count;
    return '<div class="librow' + (AC.SELSET[s.dir] ? ' sel' : '') + (onlyPend ? ' pendcell' : '')
      + '" data-dir="' + escAttr(s.dir) + '" data-nkey="' + escAttr(nodeKeyOf(s)) + '" data-csig="' + escAttr(cardSig(s)) + '"'
      + (onlyPend ? ' data-qbh="' + escAttr(pend.hash || '') + '"' : '') + '>'
      + '<label class="check chk rowchk" title="选中这一部">'
      + '<input type="checkbox" data-asel' + (AC.SELSET[s.dir] ? ' checked' : '') + '><span></span></label>'
      + '<div class="librthumb">' + thumb + '</div>'
      + '<div class="librinfo"><div class="librline">'
      + '<div class="librtitle" title="' + escAttr(s.name) + '">' + esc(s.name) + '</div>'
      + '<div class="librmeta">'
      + (onlyPend
          ? '<span class="cnttail dlmeta">下载中 ' + pendPct(pend) + '% · '
            + fmtBytes(s.bytes) + '</span>'
          : (s.online
            ? '<span class="cnttail"><i class="fmt">' + s.count + ' 集</i></span>'
            : '<span class="cnttail"><i class="fmt">' + s.count + ' 集 · </i>'
              + fmtBytes(s.bytes) + '</span>'))
      + (scoreBadge(s) ? '<em class="aniscore inline">BGM '
          + Number(s.score).toFixed(1) + '</em>' : '') + tag + '</div>'
      + '</div></div>'
      /* 行尾「查看 + ⋯」：和漫画库的「阅读 + ⋯」同一位置；动画对应的是先看一眼详情。
         `.libracts` 自带"平时压暗、hover/选中才亮"的规则，直接复用。 */
      + '<div class="libracts">'
      + '<button class="rowact" type="button" data-aniact="detail" data-dir="' + escAttr(s.dir) + '"'
      + ' title="查看详情">' + AC.iconText('eye', '查看') + '</button>'
      + '<button class="rowact" type="button" data-aniact="more" data-dir="' + escAttr(s.dir) + '"'
      + ' title="更多（详情 / 播放 / 删除）">⋯</button>'
      + '</div></div>';
  }

  function setSum(text, bad) {
    if (!sum) return;
    sum.textContent = text || '';
    /* 空字符串 = 这一页没有统计可写（首次进动画库的「还没有索引」）——
       连那颗带左分隔线的壳一起收掉，别留一条孤零零的竖线。 */
    sum.hidden = !text;
    sum.classList.toggle('bad', !!bad);
  }

  /* ---------------------------------------------------------------- 扫描进度 */
  /** 进度行那一串字。拆出来是因为 paintScan 要拿它跟节点上的旧文本比对 ——
      每次都重写 innerHTML 就白做了。 */
  function scanBits(p) {
    if (!p || !p.running) return '';
    var bits = [];
    if (p.drive) bits.push('正在扫 ' + p.drive);
    if (p.drive_n) bits.push('第 ' + p.drive_i + '/' + p.drive_n + ' 个盘');
    bits.push('已找到 ' + (p.found || 0) + ' 个视频');
    bits.push('已看 ' + (p.dirs || 0) + ' 个目录');
    if (p.elapsed) bits.push(p.elapsed + ' 秒');
    return bits.join(' · ');
  }

  /** 进度行只建一次，之后只改 `.aniscan-t` 的 textContent。
      `p` 为空 = 扫描结束，把这个节点摘掉。 */
  function paintScan(p) {
    var txt = scanBits(p);
    var el = body.querySelector('.aniscan');
    if (!txt) { if (el) el.parentNode.removeChild(el); return; }
    if (!el) {
      el = document.createElement('div');
      el.className = 'aniscan';
      el.innerHTML = '<span class="anispin" aria-hidden="true"></span>'
        + '<span class="aniscan-t"></span><span class="anibar"><i></i></span>';
      body.insertBefore(el, body.firstChild);
    }
    var t = el.querySelector('.aniscan-t');
    if (t && t.textContent !== txt) t.textContent = txt;
  }

  /** 把列表画进当前视图，**复用已有节点**。
      「重新扫描时已扫描动漫别 tm 的闪烁」。
      以前扫描轮询每 900ms 一次 `body.innerHTML = …`，每张封面的 `<img>` 都被
      重建、`opacity:0 → .ok` 重播一遍，整页闪成呼吸灯。
      现在同 `data-dir` 的节点原样留着（`insertBefore` 挪位置不会重载图片），
      只有内容签名变了才替换那一张。 */
  var _paintSeq = 0;

  function paintList(list, dim) {
    var seq = ++_paintSeq;
    var gw = 0;
    try {
      var g = body && body.querySelector ? body.querySelector('.thumbgrid') : null;
      gw = g && g.clientWidth ? g.clientWidth : 0;
    } catch (e) {}
    if (gw > 0) {
      var gcols = Math.max(5, Math.min(10, Math.round(gw / _GRID_IDEAL_W)));
      var cellW = (gw - (gcols - 1) * 16) / gcols;
      if (cellW > 0) _gridCardW = cellW;
    }
    var card = AC.view() === 'card';
    var wrapSel = card ? '.librows' : '.thumbgrid';
    var make = card ? rowOf : cardOf;
    var wrap = body.querySelector(wrapSel);
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = card ? 'librows' : 'thumbgrid';
      body.appendChild(wrap);
    }
    wrap.classList.toggle('dim', !!dim);
    /* 另一种视图的容器 / 空态残留 —— 清掉，不然切视图后会两层叠着 */
    Array.prototype.slice.call(body.children).forEach(function (c) {
      if (c !== wrap && !c.classList.contains('aniscan')) body.removeChild(c);
    });
    var cur = {};
    Array.prototype.slice.call(wrap.children).forEach(function (c) {
      var k = (c.getAttribute && (c.getAttribute('data-nkey') || c.getAttribute('data-dir'))) || '';
      if (k) cur[k] = c; else wrap.removeChild(c);
    });
    var keep = {};
    list.forEach(function (s) { keep[nodeKeyOf(s)] = 1; });
    Object.keys(cur).forEach(function (k) { if (!keep[k]) wrap.removeChild(cur[k]); });
    if (!list.length) {
      wrap.removeAttribute('aria-busy');
      return;
    }

    var hasExisting = Object.keys(cur).length > 0;
    var i = 0;
    var CHUNK = 150;
    if (list.length > CHUNK) wrap.setAttribute('aria-busy', 'true');

    function appendChunk() {
      if (seq !== _paintSeq) return;
      var end = Math.min(list.length, i + CHUNK);
      if (!hasExisting) {
        var buf = [];
        for (; i < end; i++) buf.push(make(list[i]));
        var tmp = document.createElement('div');
        tmp.innerHTML = buf.join('');
        var frag = document.createDocumentFragment();
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        wrap.appendChild(frag);
      } else {
        for (; i < end; i++) {
          var s = list[i];
          var node = cur[nodeKeyOf(s)];
          var sig = cardSig(s);
          if (node && node.getAttribute('data-csig') === sig) {
            if (wrap.children[i] !== node) wrap.insertBefore(node, wrap.children[i] || null);
            continue;
          }
          var itemTmp = document.createElement('div');
          itemTmp.innerHTML = make(s);
          var fresh = itemTmp.firstElementChild;
          if (!fresh) continue;
          if (node) {
            wrap.replaceChild(fresh, node);
            if (wrap.children[i] !== fresh) wrap.insertBefore(fresh, wrap.children[i] || null);
          } else {
            wrap.insertBefore(fresh, wrap.children[i] || null);
          }
        }
      }
      if (i < list.length) {
        if (window.requestIdleCallback) {
          window.requestIdleCallback(appendChunk, { timeout: 120 });
        } else {
          setTimeout(appendChunk, 0);
        }
        return;
      }
      wrap.removeAttribute('aria-busy');
      var LT = (typeof window !== 'undefined') ? window.LIBTHUMB : null;
      if (LT && LT.wireRelease) { try { LT.wireRelease(body); } catch (e) {} }
    }
    appendChunk();
    if (window.applyThumbSize) { try { window.applyThumbSize(); } catch (e) {} }
  }

  var FIRST_PAINT = false;

  /** 与 render() 完全一致的可见有序列表：先按筛选过滤，再按当前排序。 */
  function visibleSeries() {
    var all = (AC.data() && AC.data().series) || [];
    /* 筛选只作用于本地库列表；扫描中也不额外处理，规则一致。 */
    var list = all.filter(function (s) {
      if (AC.filter() === 'todo') return !AC.isDone(s);
      if (AC.filter() === 'done') return AC.isDone(s);
      return true;
    });
    return sortSeries(list);
  }

  function render() {
    var d = AC.data() || {};
    var all = d.series || [];
    var list = visibleSeries();
    pruneSel(list);
    /* 「不需要动画这两个字，搜索图标顺着往左占位」——
       标题节点已从 index.html 删掉，这里那句 `title.textContent='动画'` 一并删。
       不要再加 `if (title)` 兜底：元素没了就该没绑定（CODESTYLE 第 8 条）。 */
    if (d.scanning) {
      setSum('正在建立索引…');
      paintScan(d.progress);
      if (list.length) paintList(list, true);
      syncSelUI();
      AC.syncSwitches();
      return;
    }
    if (!list.length) {
      /* 有番但被筛没了：给一句人话 + 一键回到全部，别落进"没认出动画"的空态。 */
      if (all.length && AC.filter()) {
        setSum('筛出 0 部 · 共 ' + all.length + ' 部');
        paintScan(null);
        body.innerHTML = window.MHUI.empty({
          icon: 'funnel',
          compact: true,
          title: '没有符合条件的番',
          desc: AC.filter() === 'todo' ? '没有未看完的番。' : '还没有看完的番。',
          action: { label: '显示全部', cls: 'ghost small', attrs: 'data-ani="clearfilter"' }
        });
        syncSelUI();
        return;
      }
      
      var hasBlocked = !!(d.indexed && d.blocked && d.blocked.length);
      setSum(d.indexed
        ? (hasBlocked ? ('索引里 ' + d.indexed + ' 个视频，对应番剧已移入回收站') : ('索引里 ' + d.indexed + ' 个视频，但没认出动画'))
        : '', !d.indexed);
      paintScan(null);
      var where = d.indexed
        ? (hasBlocked ? ('回收站里有 ' + d.blocked.length + ' 条已移除番剧记录，可前往恢复或点下方重新扫描') : '判定看文件名里的字幕组 / 汉化组标记')
        : ((d.sources && d.sources.length) ? ('附加目录 ' + d.sources.length + ' 个') : '');
      
      body.innerHTML = window.MHUI.empty({
        icon: 'folder',
        title: d.indexed ? (hasBlocked ? '已扫到的番剧在回收站中' : '没有认出哪些是动画') : '还没有索引',
        desc: where,
        action: [
          { label: d.indexed ? '重新选择文件夹…' : '选择本地动画文件夹…', cls: 'primary small', attrs: 'data-ani="pick"' },
          { label: '逛当季新番 / 在线看', cls: 'ghost small', attrs: 'data-ani="find"' }
        ]
      });
      syncSelUI();
      return;
    }
    setSum(AC.filter()
      ? ('筛出 ' + list.length + ' / 共 ' + all.length + ' 部')
      /* 纯在线番没有本地文件（bytes 恒为 0）：不要显示「· 0 B」，那会让人以为索引坏了。 */
      : (list.length + ' 部 · ' + (d.episodes || 0) + ' 集'
         + (d.bytes ? ' · ' + fmtBytes(d.bytes) : '')
         + (d.pending ? ' · 下载中 ' + d.pending + ' 部' : '')));
    paintScan(null);
    paintList(list, false);
    /* 第一次把番卡画出来时逐卡淡入（240ms / 20ms 错开）。漫画库一直有这一层，
       动画页以前是「啪」地出现 —— 2.9 补上。启动遮罩还在时 listIn 自己会跳过。 */
    if (!FIRST_PAINT) {
      FIRST_PAINT = true;
      if (window.ANIM) {
        ANIM.armList();
        ANIM.listIn(body, AC.view() === 'card' ? '.librow' : '.thumbcell');
      }
    }
    syncSelUI();
    syncPending();
 /*：每次渲染都把两个分段滑块的 thumb 重算一次。
       它们在非 active 的 section 里宽度是 0，`SEG` 初始化那次算出来的宽就是 0，
       切过来之后蓝色滑块不跟手（ 截图：高亮停在「最近」、
       而「名称」上只有一圈焦点框）。 */
    AC.syncSwitches();
  }


  /* ---------------------------------------------------------------- 选择 */
  function selDirs() {
    var ok = {};
    visibleSeries().forEach(function (s) { if (s && s.dir) ok[s.dir] = 1; });
    return Object.keys(AC.SELSET).filter(function (d) { return !!ok[d]; });
  }
  function selCount() { return selDirs().length; }
  function hasSel() { return selCount() > 0; }

  /** 只保留当前可见列表里的（重扫/筛选后隐藏的不能继续挂在选择集里）。 */
  function pruneSel(vis) {
    var alive = {};
    (vis || visibleSeries()).forEach(function (s) { if (s && s.dir) alive[s.dir] = 1; });
    Object.keys(AC.SELSET).forEach(function (d) { if (!alive[d]) delete AC.SELSET[d]; });
  }

  function setSel(dir, on) {
    if (!dir) return;
    if (on) AC.SELSET[dir] = true; else delete AC.SELSET[dir];
    var cell = body.querySelector('[data-dir="' + AC.cssEsc(dir) + '"]');
    if (cell) {
      cell.classList.toggle('sel', !!on);
      var cb = cell.querySelector('input[data-asel]');
      if (cb) cb.checked = !!on;
    }
  }

  function setMany(pairs) {
    pairs.forEach(function (p) { setSel(p.dir, p.on); });
    syncSelUI();
  }

  function clearSel() {
    Object.keys(AC.SELSET).forEach(function (d) { delete AC.SELSET[d]; });
    Array.prototype.forEach.call(body.querySelectorAll('[data-dir].sel'), function (c) {
      c.classList.remove('sel');
      var cb = c.querySelector('input[data-asel]');
      if (cb) cb.checked = false;
    });
    syncSelUI();
  }

  /** 底部批量条：有勾选才浮现（和漫画库 `#libBatchActs` 同一套规矩）。 */
  function syncSelUI() {
    var n = selCount();
    document.body.classList.toggle('has-anisel', n > 0);
    var bar = document.getElementById('aniBatchActs');
    if (!bar) return;
    window.dockSetShown(bar, n > 0);
    var cnt = document.getElementById('aniSelCount');
    if (cnt) cnt.textContent = String(n);
    var fin = document.getElementById('aniFinishToggle')
      || (bar.querySelector && bar.querySelector('[data-aniop="finishToggle"]'));
    if (fin) {
      var list = selDirs().map(function (d) { return AC.byDir ? AC.byDir(d) : null; }).filter(Boolean);
      var infos = list.map(function (s) {
        var ci = AC.completionInfo ? (AC.completionInfo(s) || {}) : null;
        return ci || { done: !!(AC.isDone && AC.isDone(s)) };
      });
      var allDone = infos.length > 0 && infos.every(function (ci) { return !!ci.done; });
      fin.classList.toggle('on', allDone);
      if (fin.setAttribute) fin.setAttribute('aria-pressed', allDone ? 'true' : 'false');
      var sp = fin.querySelector && fin.querySelector('span');
      if (sp) sp.textContent = allDone ? '标为未看完' : '标为已看完';
      var reason = (infos.length === 1 && infos[0].reason) ? infos[0].reason : '';
      fin.title = reason || (allDone
        ? ('点击把选中的 ' + n + ' 部标为未看完')
        : ('点击把选中的 ' + n + ' 部标为已看完'));
    }
  }

  /** 下载中的卡片只改文字，不重建节点（重建会把封面闪一下）。
      数据来自 `window.ANIDL.items`（pollDl 每 2.5 秒刷新一次）。 */
  function syncPending() {
    var items = (window.ANIDL && window.ANIDL.items) || [];
    if (!items.length) return;
    var map = {};
    items.forEach(function (t) { map[t.hash] = t; });
    Array.prototype.forEach.call(body.querySelectorAll('[data-qbh]'), function (card) {
      var t = map[card.getAttribute('data-qbh')];
      if (!t) return;
      var txt = card.querySelector('.anidl');
      if (txt) txt.textContent = pendLine(t, true);
      var meta = card.querySelector('.dlmeta');
      if (meta) meta.textContent = '下载中 ' + pendPct(t) + '% · ' + fmtBytes(t.size);
    });
  }


  return {
    scoreBadge: scoreBadge, progOf: progOf, coverOf: coverOf, seenOf: seenOf,
    animeGridCoverWidth: animeGridCoverWidth,
    pendOf: pendOf, pendPct: pendPct, pendLine: pendLine, cardSig: cardSig,
    cardOf: cardOf, sortSeries: sortSeries, visibleSeries: visibleSeries, rowOf: rowOf, setSum: setSum,
    scanBits: scanBits, paintScan: paintScan, paintList: paintList, render: render,
    selDirs: selDirs, selCount: selCount, hasSel: hasSel, pruneSel: pruneSel, setSel: setSel,
    setMany: setMany, clearSel: clearSel, syncSelUI: syncSelUI, syncPending: syncPending
  };
};
