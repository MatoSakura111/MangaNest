/** 动画库子模块：finder/topic.js（从 anime-finder.js 拆分）：季度追番 / 榜单模块页与通用渲染。 */
window.MHFINDER_TOPIC = function (C) {
  'use strict';

  var esc = C.esc, escAttr = C.escAttr;
  var listEl = C.listEl, mbodyEl = C.mbodyEl;
  var backHomeBtn = C.backHomeBtn, filtersEl = C.filtersEl;

      function stashTopicView() {
        if (C.S.VIEW.mode === 'home') { C.home.stashHomeShelf(); return; }
        if (!listEl.childNodes.length) return;
        var frag = document.createDocumentFragment();
        while (listEl.firstChild) frag.appendChild(listEl.firstChild);
        C.S.TOPIC_STASH = {
          mode: C.S.VIEW.mode,
          mod: C.S.VIEW.mod,
          frag: frag,
          scroll: mbodyEl ? (mbodyEl.scrollTop || 0) : 0
        };
      }

      function afPageIn(el) {
        if (el && window.ANIM && ANIM.floatIn) {
          ANIM.floatIn(el, { ms: 240, lift: 14 });
        }
      }

      function restoreTopicView(pt) {
        if (C.S.TOPIC_STASH && pt && C.S.TOPIC_STASH.mode === pt.mode && C.S.TOPIC_STASH.mod === pt.mod) {
          var st = C.S.TOPIC_STASH;
          C.S.TOPIC_STASH = null;
          listEl.innerHTML = '';
          listEl.hidden = false;
          listEl.appendChild(st.frag);
          if (mbodyEl) mbodyEl.scrollTop = st.scroll || 0;
          afPageIn(listEl);
          return true;
        }
        C.S.TOPIC_STASH = null;
        return false;
      }

      function say(html, bad, busy) {
        listEl.innerHTML = busy
          ? '<div class="afload">' + dotsHtml() + '<em>' + html + '</em></div>'
          : '<p class="afhint' + (bad ? ' bad' : '') + '">' + html + '</p>';
      }

      /* ---- 搜索前的默认内容：本季在播 ----
          四轮：「上面拖动周一到七的半圆」→「不是圆而是一道很长的弧线」
         →「还是不够扁，直接直线吧，记得拖动手感要快和准」
         →「你这么做我还不如直接点？」（我把文字钉死了、只让游标滑，等于白送一个拖动）。

         定稿：**一条水平直线，文字跟着手指滑**。选中项永远停在正中间那根游标下面，
         横向拖动时整条文字从游标下面滑过去，松手 round 吸附到最近那个。
         「快」= 拖动期间关掉 transition，1:1 跟手，不乘系数；
         「准」= 手指移满一个 gap 正好换一天，松手 round 到最近那个。 */
      var wheelDay = -1;
      var TEXT_Y = 26;          // 星期文字中心的 y（和 .seaswheel 的高度配套）

      /** 封面 img。灰底闪烁骨架由容器 CSS 画，图加载完淡入盖住。
         ⚠ 不许再塞 <i>首字</i>：它是 position:absolute，会一直盖在图片上面
         ，
         而且那个大字根本不是软件风格。没封面 / 加载失败 = 纯灰底，不露字。 */
      function coverImg(u, w, idx) {
        if (!u) return '';
        /* 默认懒加载。首页预览条不走这里：它由 queueStripCovers 轮转取图
           （2026-12-01，40 张同时发会把服务端 8 路闸门占死）。
           ⚠ 不能再用「传 w 就不 lazy」的老判断：模块页现在也传 w=200。 */
        var eager = (typeof idx === 'number' && idx >= 0 && idx < 8);
        /* 卡片请求按 DPR 选档：1x → 400（m 档），高分屏 → 800（l 档）。 */
        var ww = w;
        if (w && w >= 200) {
          var dpr = (typeof window !== 'undefined' && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
          ww = (w * dpr >= 640) ? 800 : 400;
        }
        return '<img class="cvimg" src="' + mhAnimeCoverSrc(u, ww) + '" alt="" '
          + (eager ? 'fetchpriority="high"' : 'loading="lazy" decoding="async"')
          + ' onload="this.classList.add(\'ok\');this.parentElement&&this.parentElement.classList.add(\'ok\')"'
          + ' onerror="aniCoverRetry(this)">';
      }

      /** 通用封面网格。放送表条目和榜单条目字段不一样，这里统一吃 {name, cover, badge}。
          startIdx：全页已渲染的卡片数，eager 只给整页最前面几张（分组后不按组重置）。 */
      function cardGrid(items, empty, startIdx) {
        items = items || [];
        if (!items.length) return '<p class="afhint">' + (empty || '这里还没有内容，换个筛选或去搜索。') + '</p>';
        var base = Number(startIdx) || 0;
        return '<div class="seasgrid">' + items.map(function (it, idx) {
          /* 「一个红色的 BGM() 分，一个蓝色的 IMDB() 分，不要看着大就行」。
             拿不到的那一档**不给这个键**（不许编数字），所以经常只显示一个。 */
          var bgm = Number(it.score || 0), imdb = Number(it.imdb || 0), tags = '';
          if (bgm > 0) tags += '<em class="scbadge bgm">BGM ' + bgm.toFixed(1) + '</em>';
          if (imdb > 0) tags += '<em class="scbadge imdb">IMDb ' + imdb.toFixed(1) + '</em>';
          if (tags) tags = '<span class="scbadges">' + tags + '</span>';
          var subj = it.id || it.subject || '';
          var yr = it.year || (it.date ? String(it.date).slice(0, 4) : '');
          return '<button class="seascard" type="button" data-sname="' + escAttr(it.name) + '"'
            + ' data-subject="' + escAttr(subj) + '"'
            + ' data-year="' + escAttr(yr) + '"'
            + ' data-kind="' + escAttr(it.kind || '') + '"'
            + ' data-jp="' + escAttr(it.jp || it.name || '') + '"'
            + ' data-cover="' + escAttr(it.cover || '') + '"'
            + ' data-score="' + escAttr(it.score || '') + '"'
            + ' title="' + escAttr('搜这部：' + it.name) + '">'
            + '<span class="scimg">' + coverImg(it.cover, 320, base + idx) + tags + '</span>'
            + '<b>' + esc(it.name) + '</b></button>';
        }).join('') + '</div>';
      }

      /** 加载占位：和真卡片同尺寸的空格子（灰底 + 扫光由 .scimg 自己画）。
          「不要一片空白」——数据一到只换格子里面的内容，不跳高度。 */
      function skelCards(n) {
        var h = '<div class="seasgrid" aria-busy="true">';
        for (var i = 0; i < n; i++) h += '<div class="seascard"><span class="scimg"></span></div>';
        return h + '</div>';
      }

      function renderSeason() {
        var SEASON = C.home.season();
        var days = SEASON.days;
        if (!days.length) {
 /* 后端连不上 Bangumi 时会回 ok:false + 原因（不再 500）。
 取不到就如实写原因；还在取就是三点动画（明确要求不要「正在加载」）。 */
          if (SEASON.fail) say(esc(SEASON.fail), true);
          else say('正在取 Bangumi 放送表…', false, true);
          return;
        }
        if (wheelDay < 0 || wheelDay >= days.length) wheelDay = C.home.todayIdx();
        /* noanim：首次落位不许有过渡，否则打开搜索页时整条文字会从左往右滑一遍 */
        listEl.innerHTML = barHtml('季度追番', '本周在播 · 按天看')
          + '<div class="seas">'
          + '<div class="seaswheel noanim" data-wheel>'
          + '<div class="wheelitems"></div><i class="wheelcursor"></i>'
          + '</div>'
          + '<div class="seasmeta"></div><div class="seasbody"></div></div>';

        var host = listEl.querySelector('[data-wheel]');
        var box = host.querySelector('.wheelitems');
        var metaEl = listEl.querySelector('.seasmeta');
        var bodyEl = listEl.querySelector('.seasbody');
        var W = host.clientWidth || 520;
        /* 一天占多宽 —— 就是"拖多远换一天"。太密拖起来像没动，太散一屏放不下几天 */
        var gap = Math.min(100, Math.max(64, (W - 200) / 5));
        var btns = [];

        days.forEach(function (d, i) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'wheelbtn';
          b.textContent = d.cn || ('第' + (i + 1) + '天');
          /* 拖完手松开时浏览器还会补一个 click，别让它把位置又拽回去 */
          b.addEventListener('click', function () {
            if (Date.now() - movedAt > 260) setDay(i);
          });
          box.appendChild(b);
          btns.push(b);
        });

        /** pos 是小数：拖动时整条文字连续滑，选中项永远落在正中（游标下面）。 */
        function draw(pos) {
          host.setAttribute('data-pos', String(pos));
          btns.forEach(function (b, i) {
            var off = Math.abs(i - pos);
            b.style.transform = 'translate(-50%,-50%) translate('
              + (W / 2 + (i - pos) * gap).toFixed(1) + 'px,' + TEXT_Y + 'px)';
            /* 越远越淡，看不下去的那两端交给容器的 mask 兜住 */
            b.style.opacity = String(Math.max(0, 1 - off / 3.4));
            b.classList.toggle('on', off < 0.5);
          });
        }

        function setDay(i) {
          var prevDay = wheelDay;
          wheelDay = Math.max(0, Math.min(days.length - 1, i));
          draw(wheelDay);
          var d = days[wheelDay];
          metaEl.innerHTML = '<b>' + esc(d.cn || '') + '</b>'
            + '<span>' + ((d.items || []).length) + ' 部</span>'
            + (SEASON.at ? '<em>更新于 ' + esc(SEASON.at) + '</em>' : '');
          bodyEl.innerHTML = cardGrid(d.items, '这一天没有放送记录。');
          if (prevDay !== wheelDay && window.ANIM && ANIM.paneIn) {
            ANIM.paneIn(bodyEl, { axis: 'x', dir: wheelDay > prevDay ? 1 : -1, dist: 8, ms: 160, from: .3 });
          }
        }

        /* 拖动：1:1 跟手（除以 gap，不乘任何系数），松手 round 吸附。 */
        var drag = null;
        var movedAt = 0;
        host.addEventListener('pointerdown', function (e) {
          drag = { x: e.clientX, pos: wheelDay };
          host.classList.add('dragging');
          try { host.setPointerCapture(e.pointerId); } catch (err) { /* 老内核 */ }
        });
        host.addEventListener('pointermove', function (e) {
          if (!drag) return;
          var pos = drag.pos - (e.clientX - drag.x) / gap;
          draw(Math.max(0, Math.min(days.length - 1, pos)));
        });
        host.addEventListener('pointerup', function () {
          if (!drag) return;
          var raw = parseFloat(host.getAttribute('data-pos') || '');
          drag = null;
          host.classList.remove('dragging');   // 先恢复过渡，吸附才有 190ms 的归位
          var i = isNaN(raw) ? wheelDay : Math.round(raw);
          if (i !== wheelDay) movedAt = Date.now();
          setDay(i);
        });
        host.addEventListener('pointercancel', function () {
          drag = null;
          host.classList.remove('dragging');
          draw(wheelDay);
        });

        setDay(wheelDay);
        /* 两帧之后才放开过渡：一帧不够，样式还没提交 */
        requestAnimationFrame(function () {
          requestAnimationFrame(function () { host.classList.remove('noanim'); });
        });
      }

      function barHtml(title, desc, withSwitch) {
        var SHELF = C.home.shelf();
        var sw = withSwitch
          ? '<button class="ghost small' + (SHELF.quartersOn ? ' on' : '')
            + '" type="button" data-qsw>季度分隔：' + (SHELF.quartersOn ? '开' : '关') + '</button>'
          : '';
        return '<div class="shelfbar">'
          + '<b>' + esc(title) + '</b><span>' + esc(desc) + '</span>'
          + sw + '</div>';
      }

      function showSeason() {
        var entering = (C.S.VIEW.mode !== 'season');
        if (C.S.VIEW.mode === 'home') C.home.stashHomeShelf();
        C.S.TOPIC_STASH = null;
        C.S.VIEW.mode = 'season';
        if (backHomeBtn) backHomeBtn.hidden = false;
        if (filtersEl) filtersEl.hidden = true;
        renderSeason();
        if (entering) afPageIn(listEl);
      }

      function showGroup(k) {
        var SHELF = C.home.shelf();
        var entering = (C.S.VIEW.mode !== 'group' || C.S.VIEW.mod !== k);
        if (C.S.VIEW.mode === 'home') C.home.stashHomeShelf();
        C.S.TOPIC_STASH = null;
        C.S.VIEW.mode = 'group';
        C.S.VIEW.mod = k;
        if (backHomeBtn) backHomeBtn.hidden = false;
        if (filtersEl) filtersEl.hidden = true;
        var m = C.home.modOf(k);
        var g = SHELF[k] || {}, all = g.items || [];
        function cv(it) {
          return { name: it.name, cover: it.cover, score: it.score, imdb: it.imdb,
            id: it.id || it.subject || '', year: it.year || '',
            kind: it.kind || '', jp: it.jp || it.name || '' };
        }
        var body;
        if (!all.length) {
          /* 还在取：12 个空心卡片（同尺寸，回来只换内容）；取不到才写原因 */
          body = SHELF.fail
            ? '<div class="afhint bad">' + esc(SHELF.fail)
              + '<br><button class="ghost small" type="button" data-shelfretry>重试</button></div>'
            : skelCards(12);
        } else if (!SHELF.quartersOn) {
          body = cardGrid(all.map(cv), '这里还没有内容，换个筛选或去搜索。');
        } else {
          /* 季度组超过 12 个（评分排行/经典老番跨几十年）就自动退到年份粒度，
             否则 100 部会碎成 70 个"每组 1 部"的小标题，反而更难看。 */
          var useYears = (g.quarters || []).length > 12;
          var parts = (useYears ? g.years : g.quarters) || [];
          var seenCards = 0;
          body = parts.map(function (q) {
            var grid = cardGrid(q.items.map(cv), '', seenCards);
            seenCards += q.items.length;
            return '<div class="qsep"><b>' + esc(q.label) + '</b>'
              + '<em>' + q.items.length + ' 部</em></div>'
              + grid;
          }).join('');
        }
        listEl.innerHTML = barHtml(m.title, m.desc, true) + body;
        var rb = listEl.querySelector('[data-shelfretry]');
        if (rb) rb.onclick = function () {
          rb.disabled = true;
          C.home.retryShelf();
          listEl.innerHTML = '<div class="afload">' + dotsHtml() + '<em>正在重新取榜单…</em></div>';
        };
        if (entering) afPageIn(listEl);
      }

  return {
    afPageIn: afPageIn,
    say: say,
    renderSeason: renderSeason,
    showSeason: showSeason,
    showGroup: showGroup,
    stashTopicView: stashTopicView,
    restoreTopicView: restoreTopicView
  };
};
