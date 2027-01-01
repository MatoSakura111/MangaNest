/** 动画库子模块：finder/results.js（从 finder/search.js 拆分）：筛选 / 作品范围 / 分页 / 结果列表渲染。 */
window.MHFINDER_RESULTS = function (C) {
  'use strict';

  var S = C.S;
  var esc = C.esc, escAttr = C.escAttr;
  var post = C.post, toast = C.toast;
  var listEl = C.listEl, filtersEl = C.filtersEl, cntEl = C.cntEl;
  var errBox = C.errBox, afsubEl = C.afsubEl, worksEl = C.worksEl, pageBar = C.pageBar;
  var sels = C.sels;

  /* ---------------- 搜索页（弹层）：筛选 / 分页 / 结果渲染 ---------------- */

    var AF_TYPES = [
      { k: 'all', label: '全部类型' },
      { k: 'main', label: '正片' },
      { k: 'sp', label: '外传 / OVA / SP' },
      { k: 'movie', label: '剧场版' }
    ];

    /* 四个源的显示名。 点名加 ACG.RIP 和漫猫 ——
       ACG.RIP 排最前（他说质量非常好，补齐缺集以它为主）。 */
    var AF_SRC = { acgnx: 'ACG.RIP', comicat: '漫猫', dmhy: '花园', mikan: '蜜柑', nyaa: 'nyaa' };

    /** 标题 → 类型。顺序不能反：剧场版里也常带「外传」字样，先判 movie。 */
    function afType(title) {
      var t = String(title || '');
      if (/剧场版|劇場版|\bMovie\b|映画|the\s*movie/i.test(t)) return 'movie';
      if (/\bOVA\b|\bOAD\b|特别篇|特別篇|\bSP\b|外传|外伝|番外|Alternative|Gun\s*Gale/i.test(t)) return 'sp';
      return 'main';
    }

    function afRes(title) {
      var t = String(title || '');
      if (/2160p|4K|3840/i.test(t)) return '2160p';
      if (/1080p/i.test(t)) return '1080p';
      if (/720p/i.test(t)) return '720p';
      if (/480p/i.test(t)) return '480p';
      return '其它';
    }

    /** 排序权重。「尽可能遵循下载热度高，下载速度快，资源分辨率高，
        不用提示但你得这么做」。
        正片 > 外传 > 剧场版 是硬条件（权重差三个数量级），同类型里才比做种和分辨率；
        Mikan 没有做种数（记 0），靠分辨率 + 源内原顺序，不会被整批压到末尾。 */
    function afScore(it) {
      var ty = afType(it.title);
      var typeW = ty === 'main' ? 1e9 : (ty === 'sp' ? 1e6 : 0);
      var resW = ({ '2160p': 3000, '1080p': 2000, '720p': 1000, '480p': 200 })[afRes(it.title)] || 0;
      var seedW = (Number(it.seeders) || 0) * 12;
      /* 同分辨率时：ACG.RIP > Mikan > 漫猫。漫猫排最后不是歧视 —— 它的 RSS
         不给体积、种子直链也最慢，只适合当兜底（换源一屏全是漫猫）。 */
      var srcW = ({ acgnx: 300, dmhy: 220, mikan: 200, comicat: 90, nyaa: 0 })[it.src] || 0;
      /* 有体积的优先（漫猫一堆「—」，用户没法判断值不值得下） */
      var sizeW = Number(it.size) > 0 ? 60 : 0;
      /* 老种往后放：2011 的收藏版不该压过 2021 的 BDRip（都 1080p 时） */
      var yr = (it.pub || '').match(/(20\d{2})/);
      var age = yr ? (new Date().getFullYear() - Number(yr[1])) : 0;
      var ageW = age >= 8 ? -600 : (age >= 5 ? -150 : 0);
      return typeW + seedW + resW + srcW + sizeW + ageW;
    }

  var WORK = 'main', PAGE = 1, PAGE_SIZE = 20;
  var f = { type: 'main', res: 'all', src: 'all', group: 'all' };

      /* 当前结果里实际出现的可选值（'res' 取分辨率，其余取字幕组）。 */
      function resValues(field) {
        var seen = {};
        S.rows.forEach(function (it) {
          var v = field === 'res' ? afRes(it.title) : (it.group || '无字幕组');
          if (v) seen[v] = 1;
        });
        return Object.keys(seen);
      }
      /* 来源选项按**实际搜到的**动态出：某个源挂了就不摆一个永远 0 条的空档。 */
      function srcValues() {
        var seenSrc = {};
        S.rows.forEach(function (it) { if (it.src) seenSrc[it.src] = 1; });
        return Object.keys(AF_SRC).filter(function (k) { return seenSrc[k]; });
      }
      function optionHtml(values, allLabel) {
        return ['<option value="all">' + allLabel + '</option>']
          .concat(values.map(function (v) {
            return '<option value="' + escAttr(v) + '">' + esc(v) + '</option>';
          })).join('');
      }

      /* 只重建四个 <select> 的 <option>，不改 f（R2-4：返回/重绘不能静默重置筛选）。 */
      function buildFilterOptions() {
        var resVals = resValues('res');
        var srcVals = srcValues();
        var grpVals = resValues('group');
        sels.type.innerHTML = AF_TYPES.map(function (t) {
          return '<option value="' + t.k + '">' + t.label + '</option>';
        }).join('');
        sels.res.innerHTML = optionHtml(resVals, '全部分辨率');
        sels.src.innerHTML = '<option value="all">全部来源</option>'
          + srcVals.map(function (k) {
            return '<option value="' + k + '">' + AF_SRC[k] + '</option>';
          }).join('');
        sels.group.innerHTML = optionHtml(grpVals, '全部字幕组');
        return { res: resVals, src: srcVals, group: grpVals };
      }

      /* 把 f 当前选中值写回 <select>；旧值在新结果里不存在则回退 all。 */
      function applyFilterValues(opts) {
        opts = opts || buildFilterOptions();
        var allowed = {
          type: AF_TYPES.map(function (t) { return t.k; }),
          res: opts.res, src: opts.src, group: opts.group
        };
        ['type', 'res', 'src', 'group'].forEach(function (k) {
          var v = f[k];
          if (v !== 'all' && allowed[k].indexOf(v) < 0) v = 'all';
          f[k] = v;
          sels[k].value = v;
        });
      }

      /* 拿到新搜索结果时才把 f 复原默认（本作优先，其余全选）。 */
      function resetFilterDefaults(opts) {
        var hasMain = S.rows.some(function (it) { return afType(it.title) === 'main'; });
        f.type = hasMain ? 'main' : 'all';
        f.res = f.src = f.group = 'all';
        applyFilterValues(opts);
      }

      function filtered() {
        var out = S.rows.filter(function (it) {
          if (f.type !== 'all' && afType(it.title) !== f.type) return false;
          if (f.res !== 'all' && afRes(it.title) !== f.res) return false;
          if (f.src !== 'all' && it.src !== f.src) return false;
          if (f.group !== 'all' && (it.group || '无字幕组') !== f.group) return false;
          return true;
        });
        out.sort(function (a, b) { return afScore(b) - afScore(a); });
        return out;
      }

      /* ★ 从《命运石之门》封面点进来，结果里混着 0、剧场版、SP，
         「很明显出来的结果一定得是第一季」。所以按标题把资源分成本作 / 相关作品，
         默认只看本作；想看别的点上面那排 chips（这就是辅助功能）。 */
      function workGroup(it) {
        var t = it.title || '';
        if (/剧场版|劇場版|映画|\bMovie\b|负荷领域|既视感|the\s*movie/i.test(t)) return 'movie';
        /* 续作 / 多作品合集也算相关，不算纯第一季。
           ⚠ 别写 \b0\b —— 字幕组的 "OPUS 2.0"、"HEVC 10bit" 里都有独立的 0，
             实测会把 70 条第一季全误判成续作。只认**作品名后面**的那个 0。 */
        if (/命运石之门\s*0|Steins;?Gate\s*0|ゼロ|\bZero\b|\bS2\b|\bS02\b|第二季|Season\s*2|\bS1\s*\+\s*S2\b|TV\s*\+\s*SP\s*\+\s*MOVIE/i.test(t)) return 'sequel';
        if (afType(t) !== 'main') return 'extra';
        return 'main';
      }

      function workList() {
        return filtered().filter(function (it) {
          if (WORK === 'all') return true;
          return WORK === 'main' ? workGroup(it) === 'main' : workGroup(it) !== 'main';
        });
      }

      function paintWorks() {
        var all = filtered(), main = 0;
        all.forEach(function (it) { if (workGroup(it) === 'main') main++; });
        var groups = [['main', '本作', main], ['related', '相关作品', all.length - main],
                      ['all', '全部', all.length]];
        worksEl.innerHTML = '<span class="afwlabel">作品范围</span>'
          + groups.map(function (g) {
            return '<button class="afwchip' + (WORK === g[0] ? ' on' : '') + '"'
              + ' type="button" data-work="' + g[0] + '"' + (g[2] ? '' : ' disabled') + '>'
              + g[1] + '<em>' + g[2] + '</em></button>';
          }).join('');
        worksEl.hidden = false;
      }


      /* GitHub 那种数字方块分页：首尾 + 当前页附近 ±2，中间用 … 连接。 */
      function pagerHtml(total, cur, pages) {
        if (pages <= 1) return '';
        var nums = [1, pages], last = 0;
        for (var d = -2; d <= 2; d++) {
          var n = cur + d;
          if (n >= 1 && n <= pages && nums.indexOf(n) < 0) nums.push(n);
        }
        nums.sort(function (a, b) { return a - b; });
        var html = '<button class="afpg' + (cur <= 1 ? ' disabled' : '')
          + '" type="button" data-page="' + (cur - 1) + '"'
          + (cur <= 1 ? ' disabled' : '') + '>' + (window.ICON ? ICON.svg('chevron-left', 16) : '') + '</button>';
        nums.forEach(function (n) {
          if (n - last > 1) html += '<span class="afpgap">…</span>';
          html += '<button class="afpg' + (n === cur ? ' on' : '') + '" type="button"'
            + ' data-page="' + n + '">' + n + '</button>';
          last = n;
        });
        html += '<button class="afpg' + (cur >= pages ? ' disabled' : '')
          + '" type="button" data-page="' + (cur + 1) + '"'
          + (cur >= pages ? ' disabled' : '') + '>' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</button>'
          + '<em class="afpginfo">共 ' + total + ' 条 · ' + cur + ' / ' + pages + ' 页</em>';
        return '<div class="afpager">' + html + '</div>';
      }

      function paint() {
        if (afsubEl) afsubEl.hidden = false;
        var list = workList();
        var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
        if (PAGE > pages) PAGE = pages;
        cntEl.textContent = list.length + ' / ' + S.rows.length + ' 条';
        paintWorks();
        if (!list.length) {
          pageBar.innerHTML = '';
          pageBar.hidden = true;
          C.topic.say('这个筛选下没有结果。'
            + (WORK === 'main' ? '点上面「相关作品」或「全部」看看。' : ''));
          return;
        }
        listEl.innerHTML = list.slice((PAGE - 1) * PAGE_SIZE, PAGE * PAGE_SIZE).map(function (it) {
          var i = S.rows.indexOf(it);
          var ty = afType(it.title);
          var yr = (it.pub || '').match(/(20\d{2})/);
          var old = yr && (new Date().getFullYear() - Number(yr[1]) >= 8);
          return '<div class="afitem" data-i="' + i + '">'
            + '<div class="aft"><b>' + esc(it.title) + '</b>'
            + '<div class="afmeta">'
            + '<em class="afsrc ' + it.src + '">' + (AF_SRC[it.src] || it.src) + '</em>'
            + '<em class="aftype ' + ty + '">'
            + (ty === 'main' ? '正片' : ty === 'sp' ? '外传/OVA' : '剧场版') + '</em>'
            + '<span>' + afRes(it.title) + '</span>'
            + (it.group ? '<span>' + esc(it.group) + '</span>' : '')
            + '<span>' + (it.size ? fmtBytes(it.size) : '大小未知') + '</span>'
            + (it.pub ? '<span>' + esc(it.pub) + '</span>' : '')
            + (old ? '<em class="afold" title="发布已超过 8 年，做种通常很少，速度可能很慢">老种</em>' : '')
            + (it.seeders ? '<span>做种 ' + it.seeders + '</span>' : '')
            + '</div></div>'
            + '<div class="afacts">'
            + '<button class="primary small" type="button" data-af="dl">下载</button>'
            + '<button class="ghost small" type="button" data-af="mag"'
            + (it.magnet ? '' : ' disabled') + ' title="复制磁力">磁力</button>'
            + '</div></div>';
        }).join('');
        pageBar.innerHTML = pagerHtml(list.length, PAGE, pages);
        pageBar.hidden = pages <= 1;
      }

      function render(r) {
        S.rows = (r && r.items) || [];
        S.HAS_RESULT = true;
        var errs = (r && r.errors) || [];
        if (errBox) {
 /*：只有真正搜过动画、而且人还在「资源下载」这一页才允许出现。
             季度追番首页 / 在线看页一律不许挂这条 BT 源提示（明确要求）。 */
          if (errs.length && S.TOPIC === 'result' && S.AFMODE === 'dl') {
            errBox.innerHTML = '部分源没连上：'
              + esc(errs.map(function (x) { return String(x).split(' 没查成')[0]; }).join(' / '))
              + ' <button class="ghost small" type="button">重试</button>';
            errBox.hidden = false;
            var rb = errBox.querySelector('button');
            if (rb) rb.onclick = function () { C.search.doSearch(S.SEARCH_Q); };
          } else { errBox.hidden = true; }
        }
 /* ★ 在线看那一页开着时，异步回来的搜索结果只进缓存，绝不重画
           .aflist —— 以前就是它把页面覆盖成季度首页、让切回掉页。 */
        if (S.TOPIC !== 'result' || S.AFMODE !== 'dl') return;
        if (!S.rows.length) {
          /* 后端说明（纯网页版没有内置 BT 下载）优先于"换个名字试试"：
             这时候不是名字不对，是这条路在这个端上走不通，照实说清该换哪条路。 */
          var note = (r && r.note) ? String(r.note) : '';
          var why = (r && r.errors && r.errors.length)
            ? esc(r.errors.join('；'))
            : '换个名字试试（日文原名、英文名都行）。';
          C.topic.say(note ? esc(note) : ('没搜到。' + why), true);
          filtersEl.hidden = true;
          /* 没结果时也留着子栏 —— 它可能挂着「部分源没连上」那条错误 */
          if (afsubEl) afsubEl.hidden = !errBox || errBox.hidden;
          return;
        }
        var opts = buildFilterOptions();
        resetFilterDefaults(opts);
        filtersEl.hidden = false;
        if (afsubEl) afsubEl.hidden = false;
        PAGE = 1;
        WORK = 'main';
        /* ★ 2.7：搜索就提前侦察源（四源并行 + 前 4 候选并行体检 + 1.5×测速），
           用户还在挑的时候源已经在备；点开不再重新搜。失败完全静默。 */
        try {
          post('/api/anime/bt/scout', { name: S.SEARCH_Q || (r && r.q) || '', ep: 1 })
            .catch(function () { /* 静默 */ });
        } catch (e) { /* 静默 */ }
        /* 本作一条都没认出来（比如搜的本来就是「命运石之门 0」）就别给空页面，
           自动退回全部并说明，不假装成功。 */
        if (!filtered().some(function (it) { return workGroup(it) === 'main'; })) {
          WORK = 'all';
          toast('没单独认出本作，已显示全部结果');
        }
        paint();
      }

      function showResultShell() {
        listEl.hidden = false;
        filtersEl.hidden = true;
        worksEl.hidden = true;
        if (afsubEl) afsubEl.hidden = true;
        if (pageBar) { pageBar.hidden = true; pageBar.innerHTML = ''; }
        C.topic.say('正在搜…', false, true);
      }

      function paintResults() {
        if (!S.HAS_RESULT) { C.topic.say('正在搜…', false, true); return; }
        var wasHidden = listEl.hidden;
        /* R2-4：返回/重绘只重建 <option>，保留用户已选筛选；失效值回退 all。 */
        var opts = buildFilterOptions();
        applyFilterValues(opts);
        filtersEl.hidden = false;
        paint();                       /* paint() 会重写外部分页并设 hidden */
        listEl.hidden = false;
        worksEl.hidden = false;
        if (wasHidden) C.topic.afPageIn(listEl);
      }

  function softPaint() {
    paint();
    if (listEl && window.ANIM && ANIM.paneIn) ANIM.paneIn(listEl, { axis: 'y', dir: 1 });
  }
  function gotoPage(n) {
    PAGE = n;
    softPaint();
  }
  function setWork(w) {
    WORK = w;
    PAGE = 1;
    softPaint();
  }
  function setFilter(k, v) {
    f[k] = v;
    softPaint();
  }

  return {
    render: render,
    paintResults: paintResults,
    showResultShell: showResultShell,
    gotoPage: gotoPage,
    setWork: setWork,
    setFilter: setFilter
  };
};
