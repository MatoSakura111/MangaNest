/** 在线看子模块：dom.js（从 anime-onsrc.js 拆分）：滚动定位 / 面板骨架与 DOM / 线路与集数渲染。 */
window.MH_ONSRC_DOM = function (OS) {
  'use strict';
  var esc = OS.esc, escAttr = OS.escAttr;

 /* ---------------- 在线看（AGE 动漫源站 ·) ----------------
       方案原文：在线播放改接「AGE 动漫」的 HLS 直链，点一集就出画面，不用先下载。
       链路（搜索 → 详情 → 播放页 → 解析页 → m3u8）和「为什么要走本机中继」
       写在 backend/anime_onsrc.py 文件头，这里只管界面：
         · 搜索页（下载那条路）搜索框右边那颗「在线看」→ 命中就开这个选择器；
         · 动画详情弹层底栏的「在线看」→ 同一个入口，只是番名已经是本地那一部。
 （是个「在线看」页签：空页面、还得再点一次搜索，已删）
       拆成四小块（各 <120 行，仓库硬指标）：画弹层 / 画线路和集数 / 播一集 / 拿番名搜。 */
    /** 在线看那一页的内容。embed=true 时**不长成弹层**，直接摆在当前弹层里
        （「不要多开一个界面，就用当前界面做切页即可」）。 */
 /* ----：切页时把视口送到线路 / 集数那一段 ----
       补间走 rAF（和 anim.js 同一套），不用 CSS animation：WebView2 忙帧会把中间帧
       合并掉，看着还是「啪一下」。滚动容器两边不一样：详情页是 .mbody（overflow:auto），
       搜索页是插在 .mbody 里的 .anosrchost（.mbody 本身 overflow:hidden）。 */
    var SCROLL_SEQ = 0;

    function onsrcTweenScroll(sc, top, ms) {
      if (!sc) return;
      top = Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight));
      if (Math.abs(top - sc.scrollTop) < 2) return;
      /* 滚动交给浏览器合成器（behavior:smooth）。rAF 补间在 WebView2 忙帧时会被
         合并成「滚一下就停」—— 无头探针里实测只滚了 50px。再挂一个兜底：动画
         真被吞掉时把最终位置钉上，且只让最后一次滚动的兜底生效。 */
      var my = ++SCROLL_SEQ;
      try { sc.scrollTo({ top: top, behavior: 'smooth' }); }
      catch (e) { sc.scrollTop = top; }
      setTimeout(function () {
        if (my !== SCROLL_SEQ) return;
        if (Math.abs(sc.scrollTop - top) > 2) sc.scrollTop = top;
      }, (ms || 260) + 180);
    }
    function findScrollParent(p) {
      while (p && p !== document.body) {
        var ov = window.getComputedStyle(p).overflowY;
        if ((ov === 'auto' || ov === 'scroll') && p.scrollHeight > p.clientHeight + 2) return p;
        p = p.parentElement;
      }
      return null;
    }
 /** ★ 把某个宿主（面板 / 骨架）的顶边送到滚动区顶部，留 pad 缝。
        详情页「点在线看当场滚到番剧信息卡」用它 —— 那一刻真内容还没到，
        滚的是骨架，但骨架和真面板同一套结构，落点完全一致。 */
    function onsrcScrollToHost(host, pad, instant) {
      if (!host) return;
      var box = findScrollParent(host);
      if (!box) return;
      var top = host.getBoundingClientRect().top - box.getBoundingClientRect().top
        + box.scrollTop - (pad == null ? 8 : pad);
      /* 首次打开详情：直接钉到位，不跑 300ms 平滑滚动 —— 否则和页面浮入
         叠在一起，开头看起来像内容自己跳了一下（2026-11-30 标签页进详情）。 */
      if (instant) { box.scrollTop = top; return; }
      onsrcTweenScroll(box, top, 300);
    }

 /**：自动下滑到番剧信息卡（卡顶贴住滚动区顶部，选集就在下面）。 */
    function onsrcScrollToHead(ui) {
      /* ★ 2026-11-26：详情卡现在和搜索页同一版式 —— 标题 / 简介就在右栏顶部，
         下面才是选集。打开时再把首屏滚到选集，等于把刚做的标题区顶走。 */
      var card = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anidetail');
      if (card) return;
      var box = findScrollParent(ui.wrap && ui.wrap.parentElement) || ui.wrap.querySelector('.mbody');
      /* 详情页把源标记/番名搬进页签行之后，紧凑条的 .oshead 是空的（display:none）——
         量它只会得到 0×0，滚过去等于滚到顶。那种情况滚到「选集」那张卡。 */
      var head = ui.wrap.querySelector('.oshead');
      if (!head || !head.getClientRects().length) head = ui.wrap.querySelector('.osepssec');
      if (!box || !head) return;
      var delta = head.getBoundingClientRect().top - box.getBoundingClientRect().top;
      onsrcTweenScroll(box, box.scrollTop + delta - 8, 300);
    }
    function coverImgHtml(src) {
      return '<img class="cvimg" src="' + escAttr(src) + '" decoding="async" alt=""'
        + ' onload="this.classList.add(\'ok\');this.parentElement&&this.parentElement.classList.add(\'ok\')"'
        + ' onerror="aniCoverRetry(this)">';
    }
    /** 源站封面走本机 /api/anime/pic 代理（直连会被防盗链挡）。 */
    function onsrcCover(u, slim) {
      var raw = window.safeImgUrl(u);
      /* 默认 .oscov 116×155 用 240；.osslim 显示 240×320，按 DPR 取档（1x 240 / 1.5x 360 / 2x 480） */
      var coverW = slim
        ? ((typeof libCoverFitWidth === 'function') ? libCoverFitWidth(240) : 240)
        : 240;
      var src = raw ? window.safeImgUrl(mhAnimeCoverSrc(raw, coverW)) : '';
      return src ? coverImgHtml(src) : '';
    }
    /** 番剧信息。搜索页（keepable）输出「标签 / 值」事实表 —— 像详情页左侧那张
        信息表，一行一条；详情页 / 独立弹层继续用胶囊。 */
    function osFacts(o, lines, eps) {
      /* 搜索页和详情卡都用「标签 / 值」事实表（一行一条）；独立弹层仍是胶囊 */
      if (o.keepable || o.cardFacts) {
        var rows = '';
        var row = function (k, v) {
          if (v) rows += '<div><dt>' + k + '</dt><dd>' + esc(v) + '</dd></div>';
        };
        row('集数', eps ? (isMovie(o) ? '1 部' : eps + ' 集') : '');
        row('线路', lines ? lines + ' 条' : '');
        row('年份', o.year);
        row('类型', o.kind);
        row('状态', o.status);
        return rows;
      }
      var h = '';
      /* 详情页的 compact 条只留“本地事实表里没有”的：线路数 / 可选集数。
         年份 / 类型 / 更新状态在本地信息表里已经有一份，重复摆只会把条撑高。 */
      if (!o.compact) {
        if (o.year) h += '<em class="afsrc">' + esc(o.year) + '</em>';
        if (o.kind) h += '<em class="afsrc">' + esc(o.kind) + '</em>';
        if (o.status) h += '<em class="afsrc">' + esc(o.status) + '</em>';
      }
      if (lines) h += '<em class="aftype">' + lines + ' 条线路</em>';
      if (eps) h += '<em class="aftype">' + eps + ' 集可选</em>';
      return h;
    }
    function onsrcEmpty(ui, title, hint) {
      if (!ui.emptyEl) return;
      ui.emptyT.textContent = title;
      ui.emptyH.textContent = hint || '';
      ui.emptyH.hidden = !hint;
      ui.emptyEl.hidden = false;
    }
    function onsrcEmptyHide(ui) { if (ui.emptyEl) ui.emptyEl.hidden = true; }

    /** 选集区还没有内容：三条点（`dotsHtml` 在 core.js，和启动遮罩同一套）。
        「若下面是空的，用这种加载的图示动画就行了，
        当然不要把正在加载搞进去」—— 所以这里只有一个图标，一个字都不写。 */
    function osDots(tall) {
      return '<div class="osdots' + (tall ? ' tall' : '') + '">' + dotsHtml() + '</div>';
    }

 /** ★ 源站还没回话时，先把**和真面板同一套结构**的骨架摆出来。
        为什么不能只写一句「正在打开在线看…」：详情页要求"点完当场滚到番剧信息卡"，
        可那一刻线路和集数都还没回来，页面矮得根本滚不动。骨架先把高度撑住，
        滚动当场就能到位；真内容到了由 onsrcEmbed 原地换掉，不会再跳一下。
        `coverSrc` 是**已经拼好的 URL**（详情页给本地抽帧，不走 /api/anime/pic 代理）。 */
    function onsrcSkeleton(host, o) {
      o = o || {};
      var ui = onsrcDom({ title: o.title, label: o.label, compact: o.compact }, true);
      if (ui.descEl) ui.descEl.hidden = true;
      if (ui.factsEl) ui.factsEl.innerHTML = '';
      if (ui.epN) ui.epN.textContent = '';
      if (ui.epEl) ui.epEl.innerHTML = osDots(true);
      if (ui.msgEl) ui.msgEl.textContent = o.note || '正在打开在线看…';
      var skelCover = window.safeImgUrl(o.coverSrc);
      if (skelCover && ui.covEl) ui.covEl.innerHTML = coverImgHtml(skelCover);
      /* 骨架至少占满一屏：详情页要把"番剧信息卡"顶到滚动区最上面，如果这一页比
         视口矮，滚到底也只能挪一半（界面看到的还是"没动到位"）。
         写在 .anosrcp 上而不是宿主上 —— 真面板进来时整块被替换，样式跟着走，
         不用谁记得去清。 */
      if (o.minH) ui.wrap.style.minHeight = Math.max(320, o.minH - 20) + 'px';
      host.innerHTML = '';
      host.appendChild(ui.wrap);
      /* 骨架阶段不 hoist：本地标题/事实表/简介先留在原位，
         等真内容回来（onsrcEmbed → onsrcHoist）一次性替换；
         否则「剧集 → 在线看」会先清空本地内容再填骨架，文字大幅移动留残影。 */
      /* ⚠ 这里**不挂** host._onsrcQuit：骨架没有后台体检要停，留着它反而会让
         「切回剧集」那条路以为有真面板可 quit，跳过 detRestore（列表就再也不出来）。
         收尾统一走调用方自己的 back / detRestore。 */
      return ui;
    }

    /* ------------------------------------------------ 详情页：源信息搬进卡片
       ★ 「把搜索这套 ui 前端完美搬到卡的页面中」。
       所以详情卡不再单独做一套紧凑条，而是和搜索页同一个版式：
         · .ossrc 已移除：详情页不显示源名（播放器状态条仍保留站名）；
         · .osfacts（集数 / 线路 / 年份 / 类型 / 状态）→ 左栏事实表（[data-slot-facts]）；
         · .osname（标题）→ 右侧标题行（[data-slot-name]）；
         · .osdescbox（简介）→ 标题下面（[data-slot-desc]）。
       只搬节点、不复制：ui.descEl 等引用全部跟着走。
       剧集页签用的本地事实表和本地集数不受影响。
       ⚠ 搬走的节点不再属于 .anosrchost，host.innerHTML='' 收不到它们 ——
         每次搬之前先把上一次的清了（骨架 → 真面板这一跳就是靠这句）。 */
    function onsrcHoist(ui) {
      var card = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anidetail');
      if (!card) return;
      var slots = {};
      ['src', 'name', 'facts', 'desc'].forEach(function (k) {
        var el = card.querySelector('[data-slot-' + k + ']');
        if (el) { el.innerHTML = ''; slots[k] = el; }
      });
      var put = function (k, node) {
        if (slots[k] && node) slots[k].appendChild(node);
      };
      put('name', ui.wrap.querySelector('.osname'));
      put('name', ui.wrap.querySelector('.oskeep'));
      put('facts', ui.wrap.querySelector('[data-osfacts]'));
      put('desc', ui.wrap.querySelector('[data-osdescbox]'));
    }

    /** 「选集 N 集」和详情页页签行里的「共 N 集」是同一个数 —— 约定集数
        跟着源站标记一起待在页签行，所以两处必须同步（在线看这份是源站的集数，
        切回剧集时 anime-detail.js 会还原本地那份）。 */
    function osEpN(ui, text) {
      if (ui.epN) {
        ui.epN.textContent = (text && ui.wrap && ui.wrap.classList && ui.wrap.classList.contains('osslim'))
          ? ('共 ' + text)
          : text;
      }
      var card = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anidetail');
      var n = card && card.querySelector('[data-dlrn-count]');
      if (!n) return;
      /* 源站没给集数（没这一季 / 取线路失败）就退回本地那份，别留一个空壳 */
      n.textContent = text ? ('共 ' + text) : (n.getAttribute('data-local') || '');
    }

    function onsrcDom(o, embed) {
      var wrap = document.createElement('div');
      /* 搜索页（.osslim）：空间足够时两栏（左「海报 + 事实表」，右「标题 /
         简介 / 选集」）；播放器停靠后由 CSS 折成一列，详情和选集依次往下。
         详情页（.oscompact）把信息区收掉，只剩选集和出错行。
 历史：线路卡片整块删掉，选哪条由后端静默决定；
 「换一部」从一整张卡片 + 会换行的长芯片，收成标题下面的一行下拉。 */
      /* 结构是 .osbody > (.oshead | .osright > .osmain + .osepssec)：
         CSS 里 .oshead 横排、其余竖排，语义上仍是「信息 / 详情 / 选集」三段。
         ⚠ 类名是 .osepssec（一个 e）—— 以前 CSS 写成 .oseepssec，整块约束全部失效，
           选集列表因此永远滚不动。 */
      var inner = '<div class="osbody"><section class="ossec oshead">'
        /* 封面常驻：换一部时那张图要跟着换，没有封面就露灰底 */
        + '<div class="oscov" data-oscov>' + (o.cover ? onsrcCover(o.cover, !!(embed && o.keepable && !o.compact)) : '') + '</div>'
        + '<div class="osinfo">'
        + (o.keepable && !o.compact ? '<div class="andair" data-osair hidden></div>' : '')
        + '<div class="osfacts" data-osfacts>' + osFacts(o, 0, 0) + '</div>'
        /* 搜索页没有本地卡片：标签/封面由 /api/anime/subject 补（库卡用自己那栏）。 */
        + (o.keepable && !o.compact ? '<div class="ostags" data-ostags hidden></div>' : '')
        + '<div class="osmsgbar">'
        + '<span class="osmsgtxt" data-osmsg>正在准备…</span>'
        + '</div>'
        + '</div></section>'
        + '<div class="osright">'
        /* 详情区 —— 标题 / 简介 + 主动作。
           搜索页（.osslim）在信息头下面通栏排；详情页（oscompact）整块收掉 ——
           标题在那边已经被搬进页签行。 */
        + '<section class="ossec osmain">'
        + '<div class="osnamerow">'
        + '<b class="osname" data-osmeta-title>'
        + esc(o.label || o.title || '在线看') + '</b>'
        /* 搜索页：入库按钮跟番名同一行（「存进动画库的按钮
           应该放在番剧名字的右边」）。详情页没有这个按钮。 */
        + (o.keepable
          ? '<button class="ghost small oskeep" type="button" data-oskeep>存进动画库</button>'
          : '')
        + '</div>'
        /* 简介：3 行截断；被截断时鼠标移上去铺一层淡遮罩，点一下原地展开
           。 */
        + '<div class="osdescbox" data-osdescbox>'
        + '<div class="osdesc" data-osdesc' + (o.desc ? '' : ' hidden') + '>'
        + esc(o.desc || '') + '</div></div>'
        + '</section>'
        + '<section class="ossec osepssec">'
        + '<div class="shelfcap">' + (o.keepable && !o.compact ? '' : '<b>选集</b>')
        + '<em data-osep-n></em>'
        + '<span class="epjump-slot" data-epjump-slot hidden></span>'
        + '</div>'
        + '<div class="eplist oslist" data-oseps></div>'
        + '<div class="osempty" data-osempty hidden>'
        + '<b data-osempty-t></b><span class="hint" data-osempty-h></span></div>'
        + '</section></div></div>';
      var nav = o.backLabel
        ? ICON.btn('back', '返回' + (o.backLabel ? '：' + esc(o.backLabel) : ''), 'data-a="back"')
        : '';
      if (embed) {
        /* `osslim` = 搜索页（keepable 专用）：宽窗两栏（左海报 + 事实表，
           右标题 / 简介 + 选集），播放器停靠时由 CSS 折成一列。
           详情页那条路没有 osslim，布局不受影响。 */
        wrap.className = 'anosrcp' + (o.compact ? ' oscompact' : '')
          + (o.keepable && !o.compact ? ' osslim' : '');
 /* ★ （「下面的标题和跟在后面的副标题重复冗余…所以删掉；
           共14集放进下面遮罩的合理位置」）：这一条原来写着「番名 + 在线看·点一集即播·
           不下载 + 共 14 集」，而下面那张卡片里番名、集数各有一份 —— 整条删掉。
           · 「存进动画库」进卡片的状态行（只有搜索页那条路有它）；
           · 「共 14 集」进「选集」表头（原来那里就有一个「14 集」）。
           只有真要「返回」时才留一条窄条，不留空壳。 */
        wrap.innerHTML = (nav ? '<div class="shelfbar osbar">' + nav + '</div>' : '') + inner;
      } else {
        wrap.className = 'modal anidetail anosrc anosrcp page';
        wrap.innerHTML = '<div class="modalbox">'
          + '<div class="mhead"><b data-ostitle>' + esc(o.title || '在线看') + '</b>'
          + '</div>'
          + '<div class="mbody">' + inner + '</div>'
          + '</div>';
      }
      return {
        wrap: wrap,
        titleEl: wrap.querySelector('[data-ostitle]'),
        nameEl: wrap.querySelector('[data-osmeta-title]'),
        covEl: wrap.querySelector('[data-oscov]'),
        descEl: wrap.querySelector('[data-osdesc]'),
        descBox: wrap.querySelector('[data-osdescbox]'),
        msgEl: wrap.querySelector('[data-osmsg]'),
        epEl: wrap.querySelector('[data-oseps]'),
        epN: wrap.querySelector('[data-osep-n]'),
        factsEl: wrap.querySelector('[data-osfacts]'),
        airEl: wrap.querySelector('[data-osair]'),
        tagsEl: wrap.querySelector('[data-ostags]'),
        emptyEl: wrap.querySelector('[data-osempty]'),
        emptyT: wrap.querySelector('[data-osempty-t]'),
        emptyH: wrap.querySelector('[data-osempty-h]'),
        backBtn: wrap.querySelector('[data-a="back"]'),
        keepBtn: wrap.querySelector('[data-oskeep]'),
        jumpSlot: wrap.querySelector('[data-epjump-slot]')
      };
    }

    /** 一条线路的记号：✓ 能播 / ✕ 测过不行 / … 正在测 / 锁 = 有名无实的加密源 */

    function onsrcJumpSlot(ui) {
      var card = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anidetail');
      var cardSlot = card && card.querySelector('[data-epjump-slot]');
      return cardSlot || ui.jumpSlot || null;
    }

    function onsrcScrollBox(ui) {
      var card = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anidetail');
      if (card) {
        if (card.classList.contains('pd-split')) return card.querySelector('.mbody');
        var rb = card.querySelector('.dlrightbody');
        if (rb) {
          var oy = window.getComputedStyle ? window.getComputedStyle(rb).overflowY : '';
          if (oy === 'auto' || oy === 'scroll') return rb;
        }
        return card.querySelector('.mbody') || rb || null;
      }
      var finder = ui.wrap && ui.wrap.closest && ui.wrap.closest('.modal.anifinder');
      if (finder) {
        if (finder.classList.contains('pd-split')) {
          return finder.querySelector('.mbody');
        }
        if (window.innerWidth <= 760) {
          return finder.querySelector('.mbody > .anosrchost') || finder.querySelector('.mbody');
        }
        return ui.epEl || finder.querySelector('.mbody > .anosrchost');
      }
      return (ui.wrap && ui.wrap.querySelector('.mbody')) || ui.epEl || null;
    }

    /** 换源后按新线路重算集数并集（sid 换了，旧的 st.eps/st.have 全部作废）。 */
    function rebuildEps(st, o) {
      var seen = {}, all = [], have = {};
      st.lines.forEach(function (L) {
        if (L.vip) return;
        (L.eps || []).forEach(function (e) {
          if (!seen[e.no]) { seen[e.no] = e; all.push(e); }
          (have[e.no] = have[e.no] || []).push(L.line);
        });
      });
      all.sort(function (a, b) { return a.no - b.no; });
      st.have = have;
      st.movie = isMovie(o);
      st.ova = isOva(o);
      if (st.movie && all.length > 1) all = [all[0]];
      st.allEps = all;
      st.eps = all;
    }

    /** Bangumi 占位集行（真实在线线路还没回来时先铺）：按 st.eps 画完整可点集行，
        标题用 Bangumi 真实集名；data-ep=集号、data-oline 留空。在线 detail 回来后由
        onsrcPaintLines 正常分支原位替换，界面不闪白、不清空成骨架。
        行结构与真实集行一致（.eprow > .eplab + .epname + .epplay），点击走同一委托。 */
    /** 纯分辨率 / 画质 / 来源 token 判定（不当集名）：整段标签都由这些词与分隔符组成才算命中。
        保守：避免误杀「1080度的夏天」「86-不存在的战区」这类真实集名。 */
    var RES_TOKEN_RE = /^(?:\d{3,4}[pi]|[48]k|fhd|uhd|hd|sd|hdr|avc|\d{3,4}[x×]\d{3,4}|中字|简中|繁中|中文字幕|简体|繁体|双语|国语|日语|字幕|高清|超清|蓝光|原盘|杜比|加长|修复)$/i;
    function isResolutionLabel(s) {
      var t = String(s || '').trim();
      if (!t) return false;
      /* 先把常见「来源+画质」组合词抹平（连字符/空格），避免被分隔符切碎后留下碎片 */
      var rest = t
        .replace(/web[-\s]?dl/ig, ' ')
        .replace(/web[-\s]?rip/ig, ' ')
        .replace(/blu[-\s]?ray/ig, ' ')
        .replace(/bd[-\s]?rip/ig, ' ')
        .replace(/h\.?26[45]/ig, ' ')
        .replace(/x\.?26[45]/ig, ' ')
        .replace(/hevc/ig, ' ');
      var parts = rest.split(/[\s·:：\-—_、/|,，+]+/).filter(Boolean);
      if (!parts.length) return true;  /* 整串都是来源词（如 BDRip / WEB-DL） */
      for (var i = 0; i < parts.length; i++) {
        if (!RES_TOKEN_RE.test(parts[i])) return false;
      }
      return true;
    }

    /** 从集标签提取真实集名：去掉「第 N 集 / EP N」前缀，纯集号/空标签返回 ''；
        绝不回退番名（避免每行重复番名占位）。 */
    function epNameFromLabel(lab) {
      var s = String(lab || '').trim();
      if (!s) return '';
      var guard = 0;
      while (s && guard++ < 16) {
        var t = s.trim();
        var m = t.match(/^[【\[\(（]\s*(?:第\s*\d+(?:\.\d+)?\s*[集话話回期]|EP?\s*\d+(?:\.\d+)?)\s*[】\]\)）]/i)
          || t.match(/^第\s*\d+(?:\.\d+)?\s*[集话話回期]/)
          || t.match(/^EP?\s*\d+(?:\.\d+)?/i)
          || t.match(/^\d+(?:\.\d+)?[\s·:：\-—_、.]+(?=(?:第\s*\d+(?:\.\d+)?\s*[集话話回期]|EP?\s*\d+))/i);
        if (m) { s = t.slice(m[0].length); continue; }
        var u = t.replace(/^[\s·:：\-—_、.]+/, '');
        if (u !== t) { s = u; continue; }
        s = t;
        break;
      }
      if (!s) return '';
      if (isResolutionLabel(s)) return '';
      if (/^(?:第?\s*0*\d+(?:\.\d+)?\s*[集话話回期]?|EP?\s*\d+(?:\.\d+)?|正片)$/i.test(s)) return '';
      return s;
    }

    function mountEpList(ui, st, opts) {
      if (window.MHEPLIST) {
        st.epCtrl = window.MHEPLIST.mount({
          listEl: ui.epEl,
          slotEl: onsrcJumpSlot(ui),
          getScrollBox: function () { return onsrcScrollBox(ui); },
          items: st.eps,
          epNoOf: function (ep, idx) { return Number(ep && ep.no) || (idx + 1); },
          focusIdx: opts.focusIdx,
          focusLabel: opts.focusLabel,
          autoScroll: !!opts.autoScroll,
          renderRow: opts.renderRow,
          onHydrate: opts.onHydrate || function () { }
        });
        return;
      }
      ui.epEl.innerHTML = st.eps.map(opts.renderRow).join('');
      if (opts.onHydrate) opts.onHydrate();
    }

    function renderBgmPlaceholder(ui, st, autoScroll) {
      function row(ep) {
        /* 占位阶段：有 Bangumi 真实集名就显示，没有则显示中性加载占位，绝不拿番名充数 */
        var nm = epNameFromLabel(ep.label)
          || epNameFromLabel((st.bgmNames && st.bgmNames[ep.no]) || '')
          || '…';
        return '<button class="eprow" type="button" data-ep="' + escAttr(ep.no) + '">'
          + '<span class="eplab">' + epLabelText(st, ep) + '</span>'
          + '<span class="epname">' + esc(nm) + '</span>'
          + '<span class="epplay" data-ospage="' + escAttr(ep.no) + '" title="播放" aria-label="播放">'
          + ICON.svg('play', 14) + '</span></button>';
      }
      mountEpList(ui, st, { focusIdx: -1, focusLabel: '', autoScroll: autoScroll, renderRow: row });
      onsrcEmptyHide(ui);
    }

    /** 画当前线路的集数列表（与本地剧集共用 MHEPLIST 连续滚动与大集数速跳）。 */
    function onsrcPaintLines(ui, st, autoScroll) {
      var L = st.lines.filter(function (x) { return x.line === st.cur; })[0];
      if (!L) {
        if (st.epCtrl) { st.epCtrl.destroy(); st.epCtrl = null; }
        /* 空线路回落：真实在线线路还没回来、但 Bangumi 集数已就位（st.eps 非空）时，
           先按 st.eps 画出完整可点集行；st.eps 也为空则维持原来的清空行为。 */
        if (st.eps && st.eps.length) {
          renderBgmPlaceholder(ui, st, autoScroll);
        } else {
          ui.epEl.innerHTML = '';
        }
        return;
      }
      var mine = {};
      L.eps.forEach(function (ep) { mine[ep.no] = ep; });
      var ow = (typeof window.MH_ANIME_ONLINE_WATCH === 'function')
        ? window.MH_ANIME_ONLINE_WATCH(st.title) : null;
      var owEps = (ow && ow.eps) || {};
      var owLastEp = Number(ow && ow.ep) || st.last || 0;
      var owDone = !!(ow && ow.done);
      var owNextEp = (owDone && owLastEp > 0) ? (owLastEp + 1) : 0;
      var fmtT = function (sec) {
        sec = Math.max(0, Math.floor(Number(sec) || 0));
        var m = Math.floor(sec / 60), s2 = sec % 60;
        return m + ':' + (s2 < 10 ? '0' : '') + s2;
      };
      var focusEpNo = owNextEp > 0 ? owNextEp : owLastEp;
      var focusIdx = -1;
      if (focusEpNo > 0) {
        for (var fi = 0; fi < st.eps.length; fi++) {
          if (Number(st.eps[fi].no) === focusEpNo) { focusIdx = fi; break; }
        }
      }
      var focusLab = focusIdx >= 0
        ? epLabelText(st, st.eps[focusIdx])
        : '';
      function renderEp(ep) {
        var own = mine[ep.no];
        var who = st.have[ep.no] || [];
        var epRec = owEps[String(ep.no)] || null;
        var isNext = owNextEp > 0 && ep.no === owNextEp;
        var isLast = owLastEp > 0 && ep.no === owLastEp && !owDone;
        var isDone = !!(epRec && epRec.done) || (owDone && ep.no === owLastEp);
        var isSeen = !!epRec || ep.no === st.last;
        var cls = 'eprow' + (own ? '' : ' alt');
        var badge = '';
        if (isNext) {
          cls += ' nextup';
          badge = '<span class="epst next">下一集</span>';
        } else if (isLast) {
          cls += ' last';
          var pSec = Number((epRec && epRec.pos) || (ow && ow.pos)) || 0;
          badge = '<span class="epst cur">' + (pSec > 5 ? ('看到 ' + fmtT(pSec)) : '上次看到') + '</span>';
        } else if (isDone) {
          cls += ' seen done';
          badge = '<span class="epst done">已看到</span>';
        } else if (isSeen) {
          cls += ' seen';
          badge = '<span class="epst seen">看过</span>';
        }

        var title = own ? '' : ('这条线路没有这一集，点它会自动换到「'
          + (who.map(function (ln) {
            var x = st.lines.filter(function (y) { return y.line === ln; })[0];
            return x ? x.label : '';
          }).join(' / ') || '别的线路') + '」');
        var head = '<button class="' + cls + '" type="button" data-ep="' + escAttr(ep.no) + '"'
          + (own ? '' : ' data-oline="' + escAttr(who[0]) + '"')
          + (title ? ' title="' + escAttr(title) + '"' : '') + '>';
        /* 真实线路优先用源站 ep.label 的真实集名；源站只给集号时回退 Bangumi 集名，绝不回退番名 */
        var nm = epNameFromLabel(ep.label)
          || epNameFromLabel((st.bgmNames && st.bgmNames[ep.no]) || '')
          || '';
        if (!own) nm = (nm ? nm + ' · ' : '') + '换线';
        return head
          + '<span class="eplab">' + epLabelText(st, ep) + '</span>'
          + '<span class="epname">' + esc(nm) + '</span>'
          + badge
          + '<span class="epplay" data-ospage="' + escAttr(ep.no) + '" title="播放" aria-label="播放">'
          + ICON.svg('play', 14) + '</span></button>';
      }
      mountEpList(ui, st, {
        focusIdx: focusIdx, focusLabel: focusLab, autoScroll: autoScroll,
        renderRow: renderEp, onHydrate: function () { onsrcMarkEps(ui, st); }
      });
      if (!st.eps.length) {
        onsrcEmpty(ui, '这一部没有可播的集', '');
      } else {
        onsrcEmptyHide(ui);
      }
    }

 /**：集行不再写「可播 / 不通」—— 线路是内部实现（        「只有播放按键，一切全部静默运行」），只在整条线路测不通时把行压暗。 */
    function onsrcMarkEps(ui, st) {
      var L = st.lines.filter(function (x) { return x.line === st.cur; })[0];
      var p = L && st.probe[L.line];
      var bad = !!(p && p.state === 'bad');
      Array.prototype.forEach.call(ui.epEl.querySelectorAll('.eprow'), function (row) {
        row.classList.toggle('not', bad);
        row.title = bad ? ((p && p.reason) || '') : '';
      });
    }

    /** 电影：源站常把一部电影拆成 2~5 个「集」，要并成一条「正片」。 */
    var MOVIE_RE = /剧场版|劇場版|电影|映画|movie/i;
    function isMovie(x) {
      var s = String((x && x.platform) || '') + ' ' + String((x && x.kind) || '')
        + ' ' + String((x && x.title) || '');
      return MOVIE_RE.test(s);
    }

    /** OVA / OAD（只在单集时套用「OVA」标签；多集 OVA 不能被并成单集）。 */
    var OVA_RE = /\bOVA\b|\bOAD\b/i;
    function isOva(x) {
      var s = String((x && x.platform) || '') + ' ' + String((x && x.kind) || '')
        + ' ' + String((x && x.type) || '') + ' ' + String((x && x.title) || '');
      return OVA_RE.test(s);
    }

    /** 像分辨率数字的集号（源站把「1080P」误当集号时会写进 no）。
        注意**不含 4 / 8**：正常番剧第 4、8 集不能被误判。 */
    function isResolutionNo(n) {
      n = Number(n) || 0;
      return n === 240 || n === 360 || n === 480 || n === 540 || n === 576
        || n === 720 || n === 1080 || n === 1440 || n === 2160 || n === 4320;
    }

    /** 一集在集列表里的显示名：电影 / 单集 / 分辨率误判 → 「正片」或「第 1 集」；
        正常多集仍是「第 N 集」。绝不显示「第 1080 集」。 */
    function epLabelText(st, ep) {
      var no = Number(ep && ep.no) || 0;
      var movie = (st && st.movie != null) ? !!st.movie : isMovie(st);
      if (movie) return '正片';
      var single = !!(st && st.eps && st.eps.length === 1);
      if (single) {
        var ova = (st && st.ova != null) ? !!st.ova : isOva(st);
        if (ova) return 'OVA';
        return '第 1 集';
      }
      if (isResolutionNo(no)) return '第 1 集';
      return '第 ' + no + ' 集';
    }

  return {
    onsrcTweenScroll: onsrcTweenScroll,
    onsrcScrollToHost: onsrcScrollToHost,
    onsrcScrollToHead: onsrcScrollToHead,
    onsrcCover: onsrcCover,
    osFacts: osFacts,
    onsrcEmpty: onsrcEmpty,
    onsrcEmptyHide: onsrcEmptyHide,
    osDots: osDots,
    onsrcSkeleton: onsrcSkeleton,
    onsrcHoist: onsrcHoist,
    osEpN: osEpN,
    onsrcDom: onsrcDom,
    isMovie: isMovie,
    isOva: isOva,
    isResolutionNo: isResolutionNo,
    isResolutionLabel: isResolutionLabel,
    epLabelText: epLabelText,
    epNameFromLabel: epNameFromLabel,
    rebuildEps: rebuildEps,
    onsrcPaintLines: onsrcPaintLines
  };
};
