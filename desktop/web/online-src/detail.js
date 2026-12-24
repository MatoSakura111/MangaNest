/** 在线源子模块：detail.js — 原生双栏详情弹层 / 章节阅读与切换 / 异步源实例化 / 进出状态。 */
window.MHONLINE_DETAIL = function (O) {
  'use strict';

  var CLOSE_SVG = '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">'
    + '<path d="M4 4l8 8M12 4l-8 8"/></svg>';

  var detailWrap = null;
  var detailEsc = null;

  function safeImgUrl(u) {
    var s = String(u == null ? '' : u).trim();
    return /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(s) ? s : '';
  }

  function comicIdOf(d) {
    return (d.id !== undefined) ? d.id : d.__id;
  }

  function closeDetail() {
    if (detailEsc) { detailEsc(); detailEsc = null; }
    var w = detailWrap;
    detailWrap = null;
    if (!w) return;
    if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(w);
    else if (w.parentNode) w.parentNode.removeChild(w);
  }

  function isWebClient() {
    return (typeof window.MHWEB === 'object' && !!window.MHWEB)
      || !!(document.body && document.body.classList.contains('mh-web'));
  }

  function renderDetail() {
    var d = O.S.detail || {};
    var cid = comicIdOf(d);
    var src = O.curSource();
    var list = d.chList || [];
    var tags = O.tagRows(d.tags);
    var hist = O.histGet(O.S.cur, cid);
    var readMap = (hist && hist.read) || {};
    var fav = O.favHas(cid);
    var lastCh = (hist && hist.ep)
      ? list.filter(function (c) { return String(c.id) === String(hist.ep); })[0] : null;

    var facts = [];
    if (d.subtitle || d.subTitle) facts.push(['副标', d.subtitle || d.subTitle]);
    if (d.uploader) facts.push(['上传', d.uploader]);
    if (d.updateTime) facts.push(['更新', d.updateTime]);
    if (d.maxPage) facts.push(['页数', d.maxPage + ' 页']);
    if (list.length) facts.push(['章节', list.length + ' 话']);

    var desc = String(d.description || '');
    var longDesc = desc.length > 160;
    var descOpen = !!O.S.descOpen;
    var filterKw = String(O.S.chFilter || '').trim().toLowerCase();
    var indexed = list.map(function (c, i) { return { id: c.id, title: c.title, num: i + 1 }; });
    if (filterKw) {
      indexed = indexed.filter(function (c) {
        return String(c.title || '').toLowerCase().indexOf(filterKw) >= 0 || String(c.num).indexOf(filterKw) >= 0;
      });
    }
    if (O.S.chSortDesc) indexed = indexed.slice().reverse();

    var wrap = detailWrap;
    var fresh = false;
    if (!wrap || !wrap.parentNode) {
      wrap = document.createElement('div');
      wrap.className = 'modal page anidetail dl-c ondetail-dlg';
      document.body.appendChild(wrap);
      detailWrap = wrap;
      fresh = true;
      detailEsc = window.MHESC ? window.MHESC.push(function () { O.backHome(); }, { modal: true }) : null;
    }

    var factsHtml = facts.length
      ? '<div class="cardosfacts"><dl class="osfacts">' + facts.map(function (f) {
        return '<div><dt>' + O.esc0(f[0]) + '</dt><dd title="' + O.esc0(f[1]) + '">' + O.esc0(f[1]) + '</dd></div>';
      }).join('') + '</dl></div>' : '';

    var tagsHtml = tags.length ? tags.map(function (t) {
      var open = !!(d.__tagOpen && d.__tagOpen[t.k]);
      var show = open ? t.v : t.v.slice(0, 8);
      return '<div class="cardostags">'
        + '<span class="cardostags-h">' + O.esc0(t.k) + '</span>'
        + '<div class="cardostags-list">' + show.map(function (v) {
          return '<button class="ostag" type="button" data-q="' + O.esc0(v) + '"'
            + ' title="搜索「' + O.esc0(v) + '」">' + O.esc0(v) + '</button>';
        }).join('') + '</div>'
        + (t.v.length > 8 && !open
          ? '<button class="cardostags-more" type="button" data-tagmore="' + O.esc0(t.k) + '">展开其余 '
            + (t.v.length - 8) + ' 个</button>' : '')
        + '</div>';
    }).join('') : '';

    var actsHtml = '<div class="ondacts">'
      + (d.single
        ? '<button class="primary" type="button" id="onReadOne">' + (hist ? '继续阅读' : '开始阅读') + '</button>'
        : (lastCh
          ? '<button class="primary" type="button" id="onReadResume">继续阅读 · ' + O.esc0(lastCh.title || '上次章节') + '</button>'
            + '<button class="ghost small" type="button" id="onReadFirst">从第 1 话</button>'
          : (list.length ? '<button class="primary" type="button" id="onReadFirst">从第 1 话开始</button>' : '')))
      + '<button class="ghost small ondfav' + (fav ? ' on' : '') + '" type="button" id="onDFav">'
      + (fav ? '★ 已收藏' : '☆ 收藏') + '</button>'
      + (!isWebClient() ? '<button class="ghost small" type="button" id="onDLBtn" title="把选中的话下载成 zip 放进漫画库">下载入库</button>' : '')
      + '</div>'
      + (!isWebClient()
        ? '<div class="ondl-auto">'
          + '<button class="ghost small onautotgl" type="button" id="onAutoTgl" title="每天最多自动检查一次新话">自动追新</button>'
          + '<label class="ondl-auto-c"><input type="checkbox" id="onAutoCloud"> <span id="onAutoCloudTxt">同步传到默认仓库并生成链接</span></label>'
          + '<button class="ghost small" type="button" id="onAutoNow" title="立刻检查一次（30 秒防抖）">立即检查</button>'
          + '</div><div class="hint ondl-autostat" id="onAutoStat"></div>'
          + '<div class="hint ondl-auto-tip">提示：TG 库需已配置阅读页 Worker 地址（workersBase）才会生成 Telegraph 阅读页；未配置时图仍会传进库但不会生成阅读页。</div>'
        : '');

    var chHtml = list.length
      ? '<div class="dlrightnav">'
        + '<div class="dlrnav-l"><span class="dlrnav-count">共 ' + list.length + ' 话</span>'
        + (list.length >= 20
          ? '<input class="onchfind" id="onChFind" type="search" placeholder="筛选话数 / 标题" value="' + O.esc0(O.S.chFilter) + '">'
          : '')
        + '</div>'
        + '<div class="dlrnav-r">'
        + '<div class="seg onch-seg"><span class="seg-thumb" aria-hidden="true"></span>'
        + '<button type="button" data-chsort="asc" class="' + (!O.S.chSortDesc ? 'on' : '') + '">正序</button>'
        + '<button type="button" data-chsort="desc" class="' + (O.S.chSortDesc ? 'on' : '') + '">倒序</button>'
        + '</div></div></div>'
        + '<div class="ondet-chs">' + (indexed.length ? indexed.map(function (c) {
          var isCur = hist && String(hist.ep) === String(c.id);
          var isRead = !!readMap[String(c.id)];
          return '<button type="button" class="onch' + (isCur ? ' cur' : (isRead ? ' read' : '')) + '"'
            + ' data-e="' + O.esc0(c.id) + '" title="' + O.esc0(c.title) + '"><i>' + c.num + '</i>'
            + '<span>' + O.esc0(c.title || ('第 ' + c.num + ' 话')) + '</span></button>';
        }).join('') : '<p class="on-tip">没有匹配的章节。</p>') + '</div>'
      : (d.single ? '' : '<p class="on-tip">这个源没有返回章节列表。</p>');

    var prevLeftScroll = 0, prevChScroll = 0;
    if (!fresh) {
      var l0 = wrap.querySelector('.dlleft');
      var c0 = wrap.querySelector('.ondet-chs');
      if (l0) prevLeftScroll = l0.scrollTop;
      if (c0) prevChScroll = c0.scrollTop;
    }

    wrap.innerHTML = '<div class="modalbox">'
      + '<div class="mhead">'
      + '<button class="ghost iconbtn" type="button" data-a="close" aria-label="关闭">' + CLOSE_SVG + '</button>'
      + '</div>'
      + '<div class="mbody">'
      + '<aside class="dlleft">'
      + '<div class="andetcov"><img id="onDCover" class="skel" decoding="async" alt=""></div>'
      + (src ? '<div class="cardosrc"><em class="ossrc">' + O.esc0(src.name) + '</em></div>' : '')
      + factsHtml + tagsHtml
      + '</aside>'
      + '<div class="dlright">'
      + '<div class="cardmain">'
      + '<div class="osnamerow"><h3 class="osname" title="' + O.esc0(d.title || '') + '">'
      + O.esc0(d.title || '（没有书名）') + '</h3></div>'
      + actsHtml
      + (desc
        ? '<div class="carddesc"><p class="osdesc onddesc' + (descOpen ? ' open' : '') + '">' + O.esc0(desc) + '</p>'
          + (longDesc ? '<button type="button" class="onddesctgl" id="onDescTgl">'
            + (descOpen ? '收起简介' : '展开全文') + '</button>' : '') + '</div>'
        : '')
      + '</div>'
      + chHtml
      + '</div></div></div>';

    if (!fresh) {
      var l1 = wrap.querySelector('.dlleft');
      var c1 = wrap.querySelector('.ondet-chs');
      if (l1) l1.scrollTop = prevLeftScroll;
      if (c1) c1.scrollTop = prevChScroll;
    }

    wrap.onclick = function (ev) { if (ev.target === wrap) O.backHome(); };
    var closeBtn = wrap.querySelector('[data-a="close"]');
    if (closeBtn) closeBtn.onclick = O.backHome;

    var dt = wrap.querySelector('#onDescTgl');
    if (dt) dt.onclick = function () { O.S.descOpen = !O.S.descOpen; renderDetail(); };
    var dfav = wrap.querySelector('#onDFav');
    if (dfav) dfav.onclick = function () {
      O.favToggle({
        id: cid, title: d.title || '', subtitle: d.subtitle || d.subTitle || '',
        cover: d.cover || d.thumbnail || '', __cover: d.coverUrl || ''
      });
      renderDetail();
      O.renderHome();
    };
    var dlBtn = wrap.querySelector('#onDLBtn');
    if (dlBtn) dlBtn.onclick = function () {
      if (typeof O.openDownloadDialog === 'function') O.openDownloadDialog();
    };
    if (typeof O.bindDetailAuto === 'function') O.bindDetailAuto(cid, d);
    var resumeBtn = wrap.querySelector('#onReadResume');
    if (resumeBtn && lastCh) resumeBtn.onclick = function () { readChapter(lastCh.id); };
    var first = wrap.querySelector('#onReadFirst');
    if (first && list[0]) first.onclick = function () { readChapter(list[0].id, 0); };
    var one = wrap.querySelector('#onReadOne');
    if (one) one.onclick = function () { readChapter(null); };

    wrap.querySelectorAll('[data-chsort]').forEach(function (btn) {
      btn.onclick = function () {
        var want = btn.getAttribute('data-chsort') === 'desc';
        if (O.S.chSortDesc === want) return;
        O.S.chSortDesc = want;
        renderDetail();
      };
    });

    var cf = wrap.querySelector('#onChFind');
    if (cf) cf.oninput = function () {
      O.S.chFilter = cf.value;
      var pos = cf.selectionStart;
      renderDetail();
      var ncf = detailWrap && detailWrap.querySelector('#onChFind');
      if (ncf) { ncf.focus(); try { ncf.setSelectionRange(pos, pos); } catch (e) {} }
    };

    wrap.querySelectorAll('.onch').forEach(function (el) {
      el.onclick = function () { readChapter(el.getAttribute('data-e')); };
    });

    wrap.querySelectorAll('.ostag[data-q]').forEach(function (el) {
      el.onclick = function () {
        var q = el.getAttribute('data-q');
        if (!q) return;
        O.backHome();
        O.doSearch(q);
      };
    });

    wrap.querySelectorAll('[data-tagmore]').forEach(function (el) {
      el.onclick = function () {
        var k = el.getAttribute('data-tagmore');
        var d2 = O.S.detail || {};
        d2.__tagOpen = d2.__tagOpen || {};
        d2.__tagOpen[k] = 1;
        O.S.detail = d2;
        renderDetail();
      };
    });

    paintDetailCover();
    if (typeof O.syncSegs === 'function') O.syncSegs(wrap);
  }

  function paintDetailCover() {
    var d = O.S.detail || {};
    var img = detailWrap ? detailWrap.querySelector('#onDCover') : document.getElementById('onDCover');
    if (!img) return;
    if (d.coverUrl) {
      var cached = safeImgUrl(d.coverUrl);
      if (cached) { img.src = cached; return; }
      img.classList.remove('skel');
      return;
    }
    var curDetail = d;
    O.coverUrl({ id: comicIdOf(d), cover: d.cover, thumbnail: d.thumbnail })
      .then(function (u) {
        if (O.S.detail !== curDetail) return;
        var el = detailWrap ? detailWrap.querySelector('#onDCover') : document.getElementById('onDCover');
        var safe = safeImgUrl(u);
        if (!safe) { if (el) el.classList.remove('skel'); return; }
        d.coverUrl = safe;
        if (el) el.src = safe;
      })
      .catch(function () { img.classList.remove('skel'); });
  }

  function imageCfg(raw, comicId, epId, nl, inst) {
    var c = (inst || O.S.inst) && (inst || O.S.inst).comic;
    if (!c || typeof c.onImageLoad !== 'function') {
      return Promise.resolve({ url: raw, headers: {} });
    }
    try {
      return Promise.resolve(c.onImageLoad(raw, comicId, epId, nl)).then(function (cfg) {
        cfg = cfg || {};
        return {
          url: cfg.url || raw,
          headers: cfg.headers || {},
          nl: cfg.nl || '',
          onResponse: cfg.onResponse,
          modifyImage: cfg.modifyImage,
          onLoadFailed: cfg.onLoadFailed
        };
      }).catch(function () {
        return { url: raw, headers: {} };
      });
    } catch (e) {
      return Promise.resolve({ url: raw, headers: {} });
    }
  }

  /** 把一话的原始图地址列表组装成阅读器/下载器共用的页对象（resolve/decrypt/reorder/onFallback）。 */
  function buildChapterPages(srcKey, id, epKey, imgs, inst) {
    var fn = inst && inst.comic && inst.comic.onImageLoad;
    var chained = typeof fn === 'function' && fn.length >= 4;
    var nl = '';
    var pages = (imgs || []).map(function (raw, i) {
      var page = {
        ck: [srcKey, id, epKey == null ? '' : epKey, i].join('|'),
        url: '',
        resolve: function () {
          return imageCfg(raw, id, epKey, chained ? nl : '', inst).then(function (cfg) {
            if (chained && cfg.nl) nl = cfg.nl;
            if (typeof cfg.onResponse === 'function') page.decrypt = cfg.onResponse;
            if (cfg.modifyImage) {
              var mm = /const\s+num\s*=\s*(\d+)/.exec(String(cfg.modifyImage));
              if (mm) page.reorder = Number(mm[1]);
            }
            if (typeof cfg.onLoadFailed === 'function') {
              var triedFb = false;
              page.onFallback = function () {
                if (triedFb) return Promise.resolve(false);
                triedFb = true;
                return Promise.resolve().then(function () { return cfg.onLoadFailed(); }).then(function (fb) {
                  var nextUrl = typeof fb === 'string' ? fb : (fb && fb.url);
                  if (!nextUrl) return false;
                  var fbHeaders = (fb && fb.headers) || cfg.headers;
                  page.url = O.imgUrl(nextUrl, O.refererOf(fbHeaders),
                    { i: i, total: imgs.length, headers: fbHeaders }, srcKey);
                  return true;
                }).catch(function () { return false; });
              };
            }
            var src = O.imgUrl(cfg.url, O.refererOf(cfg.headers),
              { i: i, total: imgs.length, headers: cfg.headers }, srcKey);
            page.url = src;
            return { url: src };
          });
        }
      };
      return page;
    });
    return { pages: pages, chained: chained };
  }

  /** 阅读器打开一话与下载器取页列表的**唯一入口**。 */
  function loadChapterPagesFor(inst, srcKey, id, epKey) {
    if (!inst || !inst.comic) return Promise.reject(new Error('源还没准备好'));
    return Promise.resolve(inst.comic.loadEp(id, epKey)).then(function (r) {
      var imgs = (r && r.images) || [];
      if (!imgs.length) throw new Error('这一话没有图');
      var built = buildChapterPages(srcKey, id, epKey, imgs, inst);
      built.imgs = imgs;
      return built;
    });
  }

  function readChapter(epKey, forcePg) {
    O.setErr('');
    var d = O.S.detail || {};
    var id = comicIdOf(d);
    var chList = d.chList || [];
    var key = (epKey === undefined) ? null : epKey;
    var chIdx = -1;
    for (var ci = 0; ci < chList.length; ci++) {
      if (String(chList[ci].id) === String(key)) { chIdx = ci; break; }
    }
    var ch = chIdx >= 0 ? chList[chIdx] : null;
    var srcKey = O.S.cur;
    var gen = O.S.flowGen || 0;
    O.S.ep = key;
    O.S.readTitle = (d.title || '') + (ch ? ' · ' + ch.title : '');
    var inst = O.S.inst;
    if (!inst || !inst.comic) return;

    var prevHist = O.histGet(srcKey, id);
    var initPg = (typeof forcePg === 'number') ? forcePg
      : (prevHist && String(prevHist.ep) === String(key == null ? '' : key) ? (Number(prevHist.page) || 0) : 0);

    toast('正在加载这一话…', 1200);
    loadChapterPagesFor(inst, srcKey, id, key).then(function (built) {
      if ((O.S.flowGen || 0) !== gen || O.S.cur !== srcKey) return;
      var pages = built.pages;
      O.histTouch({
        s: srcKey,
        id: id,
        title: d.title || '',
        cover: d.coverUrl || '',
        sub: d.subtitle || d.subTitle || '',
        ep: key == null ? '' : String(key),
        epTitle: ch ? (ch.title || ('第 ' + (chIdx + 1) + ' 话')) : '',
        page: initPg,
        total: pages.length
      });
      var chapterOpts = chList.length > 1 ? {
        unit: '话',
        title: d.title || '',
        items: chList,
        idx: chIdx >= 0 ? chIdx : 0,
        onSwitch: function (targetIdx, _delta, pgOverride) {
          var target = chList[targetIdx];
          if (target) readChapter(target.id, pgOverride === 'last' ? undefined : pgOverride);
        }
      } : null;
      readerOpenRemote({
        key: 'online:' + [srcKey, id, key == null ? '' : key].join('|'),
        title: O.S.readTitle,
        pages: pages,
        serial: built.chained,
        initialPage: initPg,
        chapters: chapterOpts,
        onProgress: function (cur, tot) {
          O.histMarkPage(srcKey, id, key == null ? '' : String(key), cur, tot);
        },
        onClose: function () { if (O.S.detail && detailWrap) renderDetail(); }
      });
    }).catch(function (e) {
      if ((O.S.flowGen || 0) !== gen || O.S.cur !== srcKey) return;
      var info = O.enrichErr(e, O.S.inst);
      O.setErr('这一话取不回来：' + info.message, info.reason);
      toast('这一话取不回来：' + info.message, 3600);
    });
  }

  // ---------------- 状态转移 ----------------
  function loadInst(key) {
    if (O.S.inst && String(O.S.cur) === String(key)) return Promise.resolve(O.S.inst);
    var meta = O.S.sources.filter(function (s) { return s.key === key; })[0];
    if (!meta) return Promise.reject(new Error('没有这个源'));
    return Promise.all([
      api('/api/online/src?key=' + encodeURIComponent(key)),
      api('/api/online/data?key=' + encodeURIComponent(key)).catch(function () {
        return { ok: false, data: {} };
      })
    ]).then(function (rs) {
      var r = rs[0];
      if (!r || r.ok === false) throw new Error((r && r.error) || '脚本取不回来');
      return Promise.resolve(O.instantiate(key, r.js, meta, (rs[1] && rs[1].data) || {}));
    }).then(function (inst) {
      if (String(O.S.cur) !== String(key)) return inst;
      O.S.inst = inst;
      var job = inst.__initJob;
      if (!job) return inst;
      return Promise.race([
        job.then(function () { return O.S.inst; }),
        new Promise(function (res) { setTimeout(function () { return res(O.S.inst); }, 12000); })
      ]);
    });
  }

  function refresh() {
    return O.uiLoad().then(function () {
      return api('/api/online/sources');
    }).then(function (r) {
      O.S.sources = O.uiOrdered((r && r.sources) || []);
      O.S.repos = (r && Array.isArray(r.repos)) ? r.repos : [];
      O.S.loaded = true;
      if (!O.S.cur && O.S.sources.length) {
        var want = [(O.uiRow && O.uiRow.cur) || '', (O.uiRow && O.uiRow.def) || ''];
        var hit = want.filter(function (k) {
          return k && O.S.sources.some(function (s) { return s.key === k; });
        })[0];
        var dflt = O.S.sources.filter(function (s) { return s.key === 'copy_manga'; })[0];
        O.S.cur = hit || (dflt ? 'copy_manga' : O.S.sources[0].key);
      }
      return r;
    });
  }

  function pickSource(key, opts) {
    opts = opts || {};
    var keepView = !!opts.keepView;
    var keepFav = keepView && !!O.S.favOpen;
    var keepHist = keepView && !!O.S.histOpen;
    closeDetail();
    O.S.cur = key;
    var gen = O.S.flowGen = (O.S.flowGen || 0) + 1;
    O.uiSave({ cur: key });
    O.S.inst = null;
    O.S.view = null;
    O.S.cache = {};
    O.S.covers = {};
    O.S.tab = 0;
    O.S.expand = {};
    O.S.catOpen = keepView ? O.S.catOpen : false;
    O.S.favOpen = keepFav;
    O.S.histOpen = keepHist;
    if (!keepView) O.S.favSel = {};
    O.S.detail = null;
    O.S.q = '';
    O.S.countText = '';
    O.setErr('');
    O.S.loading = true;
    O.renderHome();
    return O.withTimeout(loadInst(key), 20000, '这个源').then(function () {
      if ((O.S.flowGen || 0) !== gen || O.S.cur !== key) return;
      O.S.loading = false;
      O.renderHome();
      return O.loadExplore(false, keepView);
    }).catch(function (e) {
      if ((O.S.flowGen || 0) !== gen || O.S.cur !== key) return;
      O.S.loading = false;
      var info = O.enrichErr(e, O.S.inst);
      O.setErr('这个源加载失败：' + info.message, info.reason);
      O.renderHome();
    });
  }

  // ---------------- 进出 ----------------
  function enter() {
    O.S.on = true;
    var sec = document.getElementById('tab-lib');
    if (sec) sec.classList.add('onlinemode');
    var p = O.pane();
    if (p) {
      p.hidden = false;
      if (window.ANIM && ANIM.paneIn) ANIM.paneIn(p, { axis: 'y', dir: 1, dist: 10, ms: 210, from: .2 });
    }
    var nm = document.getElementById('libStoreName');
    if (nm) nm.textContent = '在线源';
    O.renderLoading('正在读取源列表…');
    O.setErr('');
    O.histLoad();
    O.favPull();
    O.withTimeout(refresh(), 15000, '源列表')
      .then(function () {
        if (!O.S.on) return;
        O.renderHome();
        if (O.S.cur && !O.S.view) {
          loadInst(O.S.cur).then(function () { return O.loadExplore(false); })
            .catch(function (e) {
              if (!O.S.on) return;
              var info = O.enrichErr(e, O.S.inst);
              O.setErr('这个源加载失败：' + info.message, info.reason);
              O.renderHome();
            });
        }
      })
      .catch(function (e) {
        if (!O.S.on) return;
        var msg = (e && e.message) || String(e);
        O.setErr('');
        O.renderFail('读不到源列表', msg, enter);
      });
  }

  function leave() {
    closeDetail();
    O.S.on = false;
    O.S.detail = null;
    O.S.favOpen = false;
    O.S.histOpen = false;
    O.S.catOpen = false;
    O.S.favSel = {};
    if (typeof O.clearFavSel === 'function') O.clearFavSel();
    O.setErr('');
    var sec = document.getElementById('tab-lib');
    if (sec) sec.classList.remove('onlinemode');
    var p = O.pane();
    if (p) p.hidden = true;
    /* 退回本地库：本地内容区从上方轻落回来（与进入在线源同一条纵向轴）。 */
    var lc = document.getElementById('libContent');
    if (lc && !lc.hidden && window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(lc, { axis: 'y', dir: -1, dist: 8, ms: 200, from: .25 });
    }
    if (typeof window.syncStoreBtn === 'function') window.syncStoreBtn();
    if (window.__mhLibDirty && typeof renderLibrary === 'function') {
      window.__mhLibDirty = false;
      renderLibrary();
    }
  }

  document.addEventListener('keydown', function (e) {
    if (!O.S.on || e.key !== 'Escape') return;
    if (window.MHESC && window.MHESC.hasModal && window.MHESC.hasModal()) return;
    if (document.getElementById('readerLayer') && window.readerState && window.readerState.open) return;
    /* 在线搜索框自己处理 Esc（清空 / 收起搜索行），不要直接退出在线源。 */
    if (e.target && e.target.id === 'onQ') return;
    e.stopPropagation();
    e.preventDefault();
    if (O.S.detail) { O.backHome(); return; }
    if (O.S.favOpen) { O.S.favOpen = false; O.renderHome(); return; }
    if (O.S.histOpen) { O.S.histOpen = false; O.renderHome(); return; }
    if (O.S.catOpen) { O.S.catOpen = false; O.renderHome(); return; }
    leave();
  }, true);

  return {
    buildChapterPages: buildChapterPages,
    closeDetail: closeDetail,
    enter: enter,
    imageCfg: imageCfg,
    loadChapterPagesFor: loadChapterPagesFor,
    leave: leave,
    loadInst: loadInst,
    paintDetailCover: paintDetailCover,
    pickSource: pickSource,
    readChapter: readChapter,
    refresh: refresh,
    renderDetail: renderDetail
  };
};
