/** 详情子模块：tagpick.js（从 anime-detail.js 拆分）：标签页。 */
window.MHANIME_DETAIL_TAGPICK = function (D) {
  'use strict';
  var ctx = D.ctx, esc = D.esc, post = D.post, escPush = D.escPush,
      pageIn = D.pageIn, openDetail = D.openDetail;

  /* 左页头部「收起/展开」键图标：带竖分隔线的面板 + 朝左小箭头（16px、1.75 描边）。 */
  var PEEK_ICON = '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none"'
    + ' stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"'
    + ' aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/>'
    + '<path d="M9.5 4v16"/><path d="M16 9.5 13 12l3 2.5"/></svg>';

  function openTagPick(tag) {
    buildTagPick(tag);
  }

  function buildTagPick(tag) {
    var m = document.createElement('div');
    m.className = 'modal tagpick page';
    m.innerHTML = '<div class="modalbox">'
      + '<div class="mhead">'
      + '<b>标签 · ' + esc(tag) + '</b>'
      + '<span class="macts">'
      + '<button class="ghost small iconbtn pd-peek-tog" type="button" data-a="peektog" title="收起左页" aria-label="收起左页">'
      + PEEK_ICON + '</button>'
      + '<button class="ghost small iconbtn" type="button" data-a="close" title="关闭标签页（Esc）" aria-label="关闭标签页">'
      + (window.ICON ? ICON.svg('close', 16) : '') + '</button>'
      + '</span>'
      + '</div><div class="mbody">'
      + '<div class="anosrcp oslistpage"><div class="osrows" data-tagrows></div></div>'
      + '</div></div>';
    var rows = m.querySelector('[data-tagrows]');
    /* 库里的番**不预插**（「本地已有的不要直接进去，不然还以为
       后面的卡住了」）。列表统一等 Bangumi 回来，命中库里的行只在点击时路由到
       本地详情，外观和别的一模一样 —— 所以也不再标「本地」。
       匹配用归一化标题：本地目录名与 Bangumi 标题经常只差标点。 */
    var dataNow = (typeof ctx.data === 'function' ? ctx.data() : null) || {};
    function normTitle(s) {
      return String(s || '').replace(/[\s\u3000]/g, '')
        .replace(/[!！?？·・:：;；,，.。'"“”‘’~～\-—_/\\|（）()\[\]【】]/g, '')
        .toLowerCase();
    }
    var libByTitle = {};
    (dataNow.series || []).forEach(function (s) {
      var k = normTitle(s.name);
      if (k && !libByTitle[k]) libByTitle[k] = s;
    });

    /* 播放器正开着：先挂 pd-split 再入 DOM，避免整窗弹层背板闪一帧。 */
    var dockP = !!(window.MHPLAYER && window.MHPLAYER.isOpen());
    if (dockP) m.classList.add('pd-split');
    document.body.appendChild(m);
    /* keepOld：原页面留在栈里（只是被藏起来），保持停靠宽度；回来时不再
       从整窗重收一次 —— 否则播放器会先右后左弹一下。 */
    if (dockP) window.MHPLAYER.dockTo(m, { keepOld: true });
    pageIn(m);
    var unbindPeek = window.MHPEEK ? window.MHPEEK.attach(m) : null;
    var cardBox = m.querySelector('.modalbox');

    var escPop = escPush(shut, { page: true });
    var going = false;
    var leftClosed = false;
    var tok = 0;
    function pushTagUndo() {
      if (!window.MHUNDO) return;
      var msg = '已关闭「' + (tag || '标签') + '」';
      window.MHUNDO.push({ msg: msg, label: msg, undo: restoreTag, duration: 6000, ttl: 6000 });
    }
    function restoreTag() {
      if (leftClosed && m.isConnected && cardBox) {
        leftClosed = false;
        m.insertBefore(cardBox, m.firstChild);
        escPop = escPush(shut, { page: true });
        if (window.MHPEEK && window.MHPEEK.syncTog) window.MHPEEK.syncTog(m);
        if (window.MHPLAYER && window.MHPLAYER.watchLayout) window.MHPLAYER.watchLayout();
        return;
      }
      openTagPick(tag);
    }
    function onPlayerGone() {
      if (!leftClosed) return;
      if (window.MHPLAYER && window.MHPLAYER.isOpen()) return;
      leftClosed = false;
      shut();
    }
    document.addEventListener('mh-player-gone', onPlayerGone);
    function shut(fromBtn) {
      if (going) return;
      /* 停靠播放器时关闭键只关左页：摘下左卡片，播放器留全宽继续播；
         宿主壳等播放器关闭（mh-player-gone）后再收尾。 */
      if (!leftClosed && window.MHPLAYER && window.MHPLAYER.isDockedIn
          && window.MHPLAYER.isDockedIn(m)) {
        leftClosed = true;
        if (escPop) { escPop(); escPop = null; }
        if (cardBox && cardBox.parentNode) cardBox.parentNode.removeChild(cardBox);
        if (window.MHPLAYER.cardClosed) window.MHPLAYER.cardClosed();
        if (window.MHPLAYER.watchLayout) window.MHPLAYER.watchLayout();
        if (fromBtn) pushTagUndo();
        return;
      }
      going = true;
      tok++;                       /* 作废还没回来的请求 */
      if (escPop) { escPop(); escPop = null; }
      document.removeEventListener('mh-player-gone', onPlayerGone);
      if (unbindPeek) { unbindPeek(); unbindPeek = null; }
      var below = document.querySelectorAll('.modal.anidetail, .modal.anifinder');
      var prev = below.length ? below[below.length - 1] : null;
      if (window.MHPLAYER && window.MHPLAYER.isDockedIn && window.MHPLAYER.isDockedIn(m)) {
        if (prev) window.MHPLAYER.dockTo(prev, { keepOld: true });
        else window.MHPLAYER.close();
      }
      /* 回港页只动卡片；播放器保持原位（旧页的停靠宽度没被拆掉）。 */
      if (prev) pageIn(prev);
      if (fromBtn && !leftClosed) pushTagUndo();
      /* 换页直接摘，不做整页淡出（整页 .modal 淡出会留残影）。 */
      if (m.parentNode) m.parentNode.removeChild(m);
    }
    m.querySelector('[data-a="close"]').onclick = function () { shut(true); };
    var peekTog = m.querySelector('[data-a="peektog"]');
    if (peekTog) {
      peekTog.onclick = function (ev) {
        if (ev) ev.stopPropagation();
        if (window.MHPEEK && window.MHPEEK.toggle) window.MHPEEK.toggle(m);
      };
      peekTog.addEventListener('pointerenter', function () {
        if (window.MHPEEK && window.MHPEEK.syncTog) window.MHPEEK.syncTog(m);
      });
      if (window.MHPEEK && window.MHPEEK.syncTog) window.MHPEEK.syncTog(m);
    }
    m.onclick = function (ev) { if (ev.target === m && !m.classList.contains('pd-split')) shut(); };

    /* 已上屏的条目：`data-tagi` 就是它在这一摞里的下标（跨页累积）。 */
    var shown = [];
    var loading = false, hasMore = false, nextOffset = 0, loadFailed = false;

    /** 底部那行三点：**空列表时居中**（整页只有它），翻页时贴底。
     *  向下滚动接近底部才加载下一页；加载中显示三点，加载完撤掉，滚到下面再续。 */
    function loader(on) {
      var el = rows.querySelector('[data-tagload]');
      if (!on) { if (el && el.parentNode) el.parentNode.removeChild(el); return; }
      if (el) { if (shown.length) el.classList.add('inline'); return; }
      rows.insertAdjacentHTML('beforeend',
        '<div class="tagpickload' + (shown.length ? ' inline' : '') + '" data-tagload>'
        + dotsHtml()
        /* 首次加载（还没上屏任何卡片）：预烤只覆盖高频标签，冷门标签要走 Bangumi 实时接口，提示用户稍等。 */
        + (shown.length ? '' : '<span class="tagpickhint">冷门标签首次加载会慢一点，请稍等…</span>')
        + '</div>');
    }

    /* 封面失败一律走 aniCoverRetry（3/6/9/12 秒四次，后台在补图）。
       以前是 `this.remove()` —— 一次超时这张就永久空着，
       12 条里偶发一条白框，「进击的巨人标签也是缺个图」。 */
    function cardHtml(it, i) {
      var src = mhAnimeCoverSrc(it.cover, 400);
      var cover = src
        ? ('<img data-w="400" src="' + escAttr(src) + '" data-src="' + escAttr(src) + '" alt="" loading="lazy" decoding="async"'
          + ' onload="this.parentElement&&this.parentElement.classList.add(\'ok\')"'
          + ' onerror="aniCoverRetry(this)">')
        : '';
      return '<button class="osrowcard" type="button" data-tagi="' + i + '">'
        + '<span class="oscov">' + cover + '</span>'
        + '<span class="osrowinfo"><b>' + esc(it.title || '') + '</b>'
        + '<span class="osrowmeta">'
        + (it.year ? '<em class="afsrc">' + esc(it.year) + '</em>' : '')
        + (it.score ? '<em class="scbadge bgm">BGM ' + Number(it.score).toFixed(1) + '</em>' : '')
        + (it.platform ? '<em class="afsrc">' + esc(it.platform) + '</em>' : '')
        + '</span></span></button>';
    }

    /** 追加一页：插在三点前面，已经上屏的卡一个都不重画（不闪、不丢滚动位置）。 */
    function append(list) {
      if (!list.length) return;
      var start = shown.length;
      var html = list.map(function (it, k) { return cardHtml(it, start + k); }).join('');
      var el = rows.querySelector('[data-tagload]');
      if (el) el.insertAdjacentHTML('beforebegin', html);
      else rows.insertAdjacentHTML('beforeend', html);
      shown = shown.concat(list);
    }

    function attachLocal(it) {
      it.local = libByTitle[normTitle(it.title)] || libByTitle[normTitle(it.name)] || null;
      return it;
    }

    rows.onclick = function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-tagi]');
      if (!b) return;
      var it = shown[Number(b.getAttribute('data-tagi'))];
      if (!it) return;
      /* 库里有的：开真实详情（有剧集、可播本地文件）。外观上和别人一样，
         只有点下去才知道它是库里的。 */
      if (it.local) {
        openDetail(it.local, { keepPrev: true, below: m });
        return;
      }
      /* 和库里的卡同一张详情页（封面 / 事实 / 标签 / 简介 / 在线看）：
         叠在标签页上面，关掉它只退一层回到标签列表，原来的页面还在。 */
      openDetail({
        name: it.title, dir: '', folder: '', tag: '', count: 0, bytes: 0,
        latest: 0, eps: [], online: true, sid: it.sid || it.id || '', source: '',
        cover: it.cover || '', seenLabel: '', sites: [], score: it.score || 0,
        tags: it.tags || [], desc: it.desc || '', year: it.year || '',
        kind: it.kind || '', status: '', _unkept: true
      }, { keepPrev: true, below: m });
    };

    function fail(msg) {
      rows.innerHTML = '<div class="tagpickmsg">' + esc(msg) + '</div>'
        + '<button class="ghost small" type="button" data-tagretry>重试</button>';
      var b = rows.querySelector('[data-tagretry]');
      if (b) b.onclick = function () { start(); };
    }

    /** 一页到了 / 一页挂了。已经上屏的内容**不许清掉**（清掉就等于"卡住了"）。
     *  失败后停止自动触底重试（否则每次 scroll 都重发请求、叠一行同样的错误），
     *  只留一条带「重试」按钮的提示，由用户决定何时再拉。 */
    function onFail(msg) {
      loader(false);
      loadFailed = true;
      if (!shown.length) { fail(msg); return; }
      var oldMsg = rows.querySelector('[data-tagfail]');
      if (oldMsg) oldMsg.parentNode.removeChild(oldMsg);
      var oldBtn = rows.querySelector('[data-tagmore]');
      if (oldBtn) oldBtn.parentNode.removeChild(oldBtn);
      rows.insertAdjacentHTML('beforeend',
        '<div class="tagpickmsg" data-tagfail>' + esc(msg) + '</div>'
        + '<button class="ghost small" type="button" data-tagmore>重试</button>');
      var moreBtn = rows.querySelector('[data-tagmore]');
      if (moreBtn) moreBtn.onclick = function () {
        if (loading) return;
        var mEl = rows.querySelector('[data-tagfail]');
        if (mEl) mEl.parentNode.removeChild(mEl);
        moreBtn.parentNode.removeChild(moreBtn);
        loadFailed = false;
        /* 缓存先上屏后刷新首页失败：重拉首页；续页失败：重拉同一 offset。 */
        if (hasMore) load(nextOffset, tok);
        else if (!nextOffset) load(0, tok, true);
        else start();
      };
    }

    /* Bangumi v0 的 search/subjects 实测**一页最多 20 条**（limit 传 50 也只回 20）；
       以前一次性连拉 5 页到 100 条就停，翻几下就没了。现在改为滚到底部再加载下一页，
       上限放到 1000 条（50 页），每页加载时底部显示三点动画。 */
    var CAP = 1000;

    var TAG_CACHE_MAX = 20, TAG_CACHE_TTL = 7 * 864e5;
    function tagCacheKey() { return 'mh_tag_v1_' + tag; }
    function readTagCache() {
      try {
        var raw = localStorage.getItem(tagCacheKey());
        if (!raw) return null;
        var doc = JSON.parse(raw);
        if (doc && doc.at && Date.now() - Number(doc.at) > TAG_CACHE_TTL) {
          localStorage.removeItem(tagCacheKey());
          return null;
        }
        return (doc && doc.ok && Array.isArray(doc.items) && doc.items.length) ? doc : null;
      } catch (e) { return null; }
    }
    /** 只缓存精简字段 + 最近 20 个标签：localStorage 配额有限，60 条×1200 字简介很容易撑爆。 */
    function writeTagCache(r) {
      try {
        if (!r || !r.ok || !Array.isArray(r.items)) return;
        var slim = r.items.slice(0, 60).map(function (it) {
          return {
            id: it.id, sid: it.sid, title: it.title, name: it.name,
            cover: it.cover, year: it.year, score: it.score,
            platform: it.platform, kind: it.kind,
            tags: it.tags, eps: it.eps,
            desc: String(it.desc || '').slice(0, 200)
          };
        });
        localStorage.setItem(tagCacheKey(), JSON.stringify({
          ok: true, at: Date.now(), offset: 0, total: r.total,
          hasMore: r.hasMore, items: slim
        }));
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('mh_tag_v1_') === 0) keys.push(k);
        }
        if (keys.length > TAG_CACHE_MAX) {
          keys.sort(function (a, b) {
            var ta = 0, tb = 0;
            try { ta = Number(JSON.parse(localStorage.getItem(a)).at) || 0; } catch (e) { }
            try { tb = Number(JSON.parse(localStorage.getItem(b)).at) || 0; } catch (e) { }
            return ta - tb;
          });
          for (var j = 0; j < keys.length - TAG_CACHE_MAX; j++) {
            if (keys[j] !== tagCacheKey()) localStorage.removeItem(keys[j]);
          }
        }
      } catch (e) { }
    }

    function load(offset, mine, replaceFirst) {
      loading = true;
      loader(true);
      post('/api/anime/tag', { tag: tag, offset: offset }).then(function (r) {
        if (!m.isConnected || mine !== tok) return;   /* 页已关 / 又重试了 */
        loading = false;
        if (!r || r.ok === false) { loader(false); onFail((r && r.error) || '标签搜索失败'); return; }
        loadFailed = false;
        var items = (r.items || []).map(attachLocal);
        if (offset === 0) writeTagCache(r);
        /* 缓存先上屏、后台刷新首页时，用户可能已经往下翻看缓存列表：
           这时不整表清空（会把人拽回顶部），保留已上屏缓存，下一页从 shown.length 续拉。 */
        var keepScrolled = offset === 0 && replaceFirst && scroller && scroller.scrollTop > 8;
        if (offset === 0 && replaceFirst && !keepScrolled) {
          rows.innerHTML = '';
          shown = [];
        }
        /* 空结果判断必须在清空之后：缓存先上屏时后台刷新返回空，不能把列表清成空白。 */
        if (!items.length && !shown.length) { loader(false); fail('这个标签下没有找到番'); return; }
        if (!keepScrolled) append(items);
        var next = keepScrolled ? shown.length : ((Number(r.offset) || offset) + items.length);
        nextOffset = next;
        hasMore = !!(r.hasMore && items.length && next < CAP && next < (Number(r.total) || 0));
        loader(false);
        /* 第一页没铺满一屏时用户根本滚不动：直接续一页，直到能滚动或没有更多。 */
        if (hasMore) {
          var body = m.querySelector('.mbody');
          if (body && body.scrollHeight <= body.clientHeight + 80) load(nextOffset, mine);
        }
      }, function (e) {
        if (!m.isConnected || mine !== tok) return;
        loading = false;
        loader(false);
        onFail('标签搜索失败：' + ((e && e.message) || e));
      });
    }

    /* 向下滚动接近底部（提前 420px 预热）才触发下一页加载；失败后等用户点「重试」。 */
    var scroller = m.querySelector('.mbody');
    function maybeLoadMore() {
      if (loading || !hasMore || loadFailed || !m.isConnected) return;
      if (nextOffset >= CAP) { hasMore = false; return; }
      var body = scroller || m.querySelector('.mbody');
      if (!body) return;
      if (body.scrollTop + body.clientHeight >= body.scrollHeight - 420) {
        load(nextOffset, tok);
      }
    }
    if (scroller) scroller.addEventListener('scroll', maybeLoadMore, { passive: true });

    function start() {
      var mine = ++tok;
      shown = [];
      loading = false;
      hasMore = false;
      nextOffset = 0;
      loadFailed = false;
      rows.innerHTML = '';
      var cached = readTagCache();
      if (cached) {
        /* 有本地缓存先同帧上屏，后台静默刷新，不显示整页三点加载。 */
        append(cached.items.map(attachLocal));
        load(0, mine, true);
        return;
      }
      /* 页已经开好了，这里只负责把第一页填进来；网络慢时用户看到的是
         标题 + 居中的三点，而不是「点了没动静」。 */
      load(0, mine, false);
    }
    start();
  }
  window.MH_TAG_OPEN = openTagPick;

  /* 标签 chip 悬停 / 触摸 / 聚焦即预取第一页（只预热服务端 TAG_CACHE，不写浏览器缓存），
     每个标签只触发一次；打开标签页时服务端可直接命中。 */
  if (!window.__MH_TAG_PREFETCH_BOUND) {
    window.__MH_TAG_PREFETCH_BOUND = true;
    var prefetched = {};
    var warm = function (ev) {
      var b = ev.target && ev.target.closest && ev.target.closest('[data-ostag]');
      if (!b) return;
      var t = String(b.getAttribute('data-ostag') || '').trim();
      if (!t || prefetched[t]) return;
      prefetched[t] = 1;
      try { post('/api/anime/tag', { tag: t, offset: 0 }).catch(function () { }); } catch (e) { }
    };
    document.addEventListener('pointerover', warm, { passive: true });
    document.addEventListener('touchstart', warm, { passive: true });
    document.addEventListener('focusin', warm);
  }

  return { openTagPick: openTagPick };
};