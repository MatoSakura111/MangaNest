/** 在线源子模块：flow.js — 探索加载 / 分类与搜索翻页 / 打开详情。 */
window.MHONLINE_FLOW = function (O) {
  'use strict';

  function decorate(list) {
    return (list || []).map(function (c) {
      var o = Object.assign({}, c);
      O.S.covers[c.id] = O.coverUrl(c);
      return o;
    });
  }

  function settled(p) { return Promise.resolve(p); }

  var openSeq = 0;

  function flowStale(gen, cur, tab) {
    if ((O.S.flowGen || 0) !== gen) return true;
    if (cur !== undefined && O.S.cur !== cur) return true;
    if (tab !== undefined && O.S.tab !== tab) return true;
    return false;
  }

  function reportErr(prefix, err) {
    var info = typeof O.enrichErr === 'function'
      ? O.enrichErr(err, O.S.inst)
      : { message: (err && err.message) ? err.message : String(err || ''), reason: (err && err.onlineReason) || '' };
    O.setErr(prefix + info.message, info.reason);
  }

  function countOf(v) {
    if (!v) return '';
    if (v.kind === 'grid') return '共 ' + (v.comics || []).length + ' 本';
    var n = 0;
    (v.sections || []).forEach(function (s) { n += (s.comics || []).length; });
    return n ? ('共 ' + n + ' 本') : '';
  }

  function decorateSections(secs) {
    return secs.map(function (s) {
      return { title: s.title, comics: decorate(s.comics) };
    });
  }

  function loadExplore(force, keepView) {
    var inst = O.S.inst;
    var ex = (inst && inst.explore) || [];
    var i = O.S.tab || 0;
    var gen = O.S.flowGen = (O.S.flowGen || 0) + 1;
    var cur0 = O.S.cur;
    var key = O.S.cur + '#' + i;
    var stay = !!keepView && (O.S.favOpen || O.S.histOpen);
    if (!force && O.S.cache[key]) {
      if (!stay) { O.S.favOpen = false; O.S.histOpen = false; }
      O.S.view = O.S.cache[key];
      if (stay) O.renderHome();
      else O.renderHome({ axis: 'x', dir: 1, dist: 10, ms: 180, from: .25 });
      return;
    }
    var e = ex[i];
    if (!e) {
      if (!stay) { O.S.favOpen = false; O.S.histOpen = false; }
      O.S.view = { kind: 'none' };
      if (!stay) O.renderHome();
      return;
    }
    if (!stay) { O.S.favOpen = false; O.S.histOpen = false; }
    O.S.loading = true; O.S.expand = {};
    O.setErr(''); O.S.countText = '';
    if (!stay) O.renderHome();
    /* keepView：从收藏 / 历史跨源打开详情时，探索页在后台加载，底层界面保持不动。 */
    var t = e.type || 'singlePageWithMultiPart';
    var job;
    if (t === 'multiPageComicList') {
      if (typeof e.load === 'function') {
        job = settled(e.load(1)).then(function (r) {
          return {
            kind: 'grid', mode: 'explore', comics: decorate(r && r.comics),
            page: 1, maxPage: (r && r.maxPage) || 1, title: e.title
          };
        });
      } else if (typeof e.loadNext === 'function') {
        job = settled(e.loadNext(null)).then(function (r) {
          return {
            kind: 'grid', mode: 'explore', comics: decorate(r && r.comics),
            page: 1, maxPage: 1, next: (r && r.next) || null, cursor: true, title: e.title
          };
        });
      } else {
        throw new Error('这个探索页既没有 load 也没有 loadNext');
      }
    } else if (t === 'multiPartPage') {
      job = settled(e.load(null)).then(function (arr) {
        return { kind: 'sections', sections: decorateSections(O.sectionsFromArray(arr)) };
      });
    } else if (t === 'mixed') {
      job = settled(e.load(0)).then(function (r) {
        var rows = (r && r.data) || [];
        var secs = [];
        rows.forEach(function (x) {
          if (Array.isArray(x)) secs.push({ title: '', comics: x });
          else if (x && x.comics) secs.push({ title: x.title, comics: x.comics });
        });
        return { kind: 'sections', sections: decorateSections(secs) };
      });
    } else {
      job = settled(e.load()).then(function (obj) {
        return { kind: 'sections', sections: decorateSections(O.sectionsFromObject(obj)) };
      });
    }
    job.then(function (v) {
      if (flowStale(gen, cur0, i)) return;
      O.S.loading = false;
      O.S.cache[key] = v;
      O.S.view = v;
      O.S.countText = countOf(v);
      if (O.S.favOpen || O.S.histOpen) O.renderHome();
      else O.renderHome({ axis: 'y', dir: 1, dist: 8, ms: 190, from: .25 });
    }).catch(function (err) {
      if (flowStale(gen, cur0, i)) return;
      O.S.loading = false;
      O.S.view = { kind: 'none' };
      O.renderHome();
      reportErr('这个探索页打不开：', err);
    });
  }

  function pageTo(page) {
    var v = O.S.view || {};
    if (!O.S.inst || !page) return;
    var gen = O.S.flowGen = (O.S.flowGen || 0) + 1;
    var cur0 = O.S.cur;
    var e = ((O.S.inst.explore || [])[O.S.tab || 0]) || null;
    var cc = O.S.inst.categoryComics;
    var sc = O.S.inst.search;
    if (v.cursor) {
      if (!v.next) return;
      O.S.loading = true; O.renderHome();
      var cursorJob;
      if (v.mode === 'search' && sc && typeof sc.loadNext === 'function') {
        cursorJob = settled(sc.loadNext(v.q, v.opts || O.optionsFrom(sc.optionList), v.next));
      } else if (e && typeof e.loadNext === 'function') {
        cursorJob = settled(e.loadNext(v.next));
      } else {
        O.S.loading = false; O.renderHome(); return;
      }
      cursorJob.then(function (r) {
        if (flowStale(gen, cur0)) return;
        O.S.loading = false;
        O.S.view = Object.assign({}, v, {
          kind: 'grid',
          comics: decorate(r && r.comics),
          page: v.page + 1,
          maxPage: 1,
          next: (r && r.next) || null,
          cursor: true
        });
        O.S.countText = countOf(O.S.view);
        O.renderHome({ axis: 'y', dir: 1, dist: 8, ms: 180, from: .25 });
      }).catch(function (err) {
        if (flowStale(gen, cur0)) return;
        O.S.loading = false; O.renderHome();
        reportErr('翻页失败：', err);
      });
      return;
    }
    if (page < 1 || page > (v.maxPage || 1)) return;
    O.S.loading = true; O.renderHome();
    var job;
    if (v.mode === 'search' && sc && typeof sc.load === 'function') {
      job = settled(sc.load(v.q, v.opts || O.optionsFrom(sc.optionList), page));
    } else if (v.mode === 'cat' && cc && typeof cc.load === 'function') {
      job = settled(cc.load(v.cat, v.param, v.opts || O.optionsFrom(cc.optionList), page));
    } else if (e && typeof e.load === 'function') {
      job = settled(e.load(page));
    } else {
      O.S.loading = false; O.renderHome(); return;
    }
    job.then(function (r) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = Object.assign({}, v, {
        kind: 'grid',
        comics: decorate(r && r.comics),
        page: page,
        maxPage: (r && r.maxPage) || v.maxPage
      });
      O.S.countText = countOf(O.S.view);
      O.renderHome({ axis: 'y', dir: 1, dist: 8, ms: 180, from: .25 });
    }).catch(function (err) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false; O.renderHome();
      reportErr('翻页失败：', err);
    });
  }

  function loadCat(cat, param, page, opts) {
    var cc = O.S.inst && O.S.inst.categoryComics;
    if (!cc || typeof cc.load !== 'function') return O.setErr('这个源没有分类浏览');
    var gen = O.S.flowGen = (O.S.flowGen || 0) + 1;
    var cur0 = O.S.cur;
    // 无 param 时传 null，兼容源脚本里的 `param ?? defaultVal`
    var prm = param ? param : null;
    var chosen = Array.isArray(opts) ? opts : O.optionsFrom(cc.optionList);
    var pg = page || 1;
    O.S.loading = true; O.S.catOpen = false; O.S.favOpen = false; O.S.histOpen = false;
    O.setErr(''); O.renderHome();
    settled(cc.load(cat, prm, chosen, pg)).then(function (r) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = {
        kind: 'grid', mode: 'cat', comics: decorate(r && r.comics),
        page: pg, maxPage: (r && r.maxPage) || 1,
        title: cat, cat: cat, param: prm, opts: chosen
      };
      O.S.countText = countOf(O.S.view);
      O.renderHome({ axis: 'y', dir: 1, dist: 8, ms: 180, from: .25 });
    }).catch(function (err) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false; O.renderHome();
      reportErr('分类打不开：', err);
    });
  }

  function doSearch(kw, opts, page) {
    kw = String(kw || '').trim();
    if (!kw) return O.setErr('先输入搜索词');
    if (!O.S.cur) return O.setErr('先选一个源');
    var gen = O.S.flowGen = (O.S.flowGen || 0) + 1;
    var cur0 = O.S.cur;
    var pg = page || 1;
    var chosen = Array.isArray(opts) ? opts : null;
    O.setErr('');
    O.S.q = kw;
    O.S.detail = null;
    O.S.loading = true; O.S.catOpen = false; O.S.favOpen = false; O.S.histOpen = false;
    O.S.countText = ''; O.renderHome();
    O.loadInst(O.S.cur).then(function (inst) {
      if (!chosen) chosen = O.optionsFrom(inst && inst.search && inst.search.optionList);
      return O.runSearch(inst, kw, chosen, pg);
    }).then(function (res) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = {
        kind: 'grid', mode: 'search', q: kw, opts: chosen,
        comics: decorate(res && res.comics),
        page: pg, maxPage: (res && res.maxPage) || 1,
        next: (res && res.next) || null,
        cursor: !!(res && res.next && !res.maxPage),
        title: '「' + kw + '」的结果'
      };
      O.S.countText = countOf(O.S.view);
      O.renderHome({ axis: 'y', dir: 1, dist: 8, ms: 180, from: .25 });
      if (!O.S.view.comics.length) O.setErr('这个源没搜到内容（也可能被限流或需登录）');
    }).catch(function (e) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.renderHome();
      reportErr('搜索失败：', e);
    });
  }

  function openComic(id, read) {
    if (!O.S.inst) return;
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
    var myOpen = ++openSeq;
    O.setErr('');
    toast('正在取详情…', 1200);
    Promise.resolve(O.S.inst.comic.loadInfo(id)).then(function (info) {
      if (myOpen !== openSeq || flowStale(gen, cur0)) return;
      O.S.detail = info || {};
      if (O.S.detail.id === undefined) O.S.detail.__id = id;
      O.S.detail.chList = O.flatChapters(O.S.detail.chapters);
      O.S.detail.single = !O.S.detail.chList.length &&
        typeof O.S.inst.comic.loadEp === 'function';
      O.S.detail.coverUrl = '';
      O.S.chFilter = '';
      O.S.descOpen = false;
      if (read) {
        O.readChapter(O.S.detail.single ? null : (O.S.detail.chList[0] || {}).id);
        return;
      }
      O.renderDetail();
    }).catch(function (e) {
      if (myOpen !== openSeq || flowStale(gen, cur0)) return;
      reportErr('详情取不回来：', e);
    });
  }

  var TAG_SKIP = /^(view|views|likes|like_count|likescount|pages?|maxpage|updatetime|update_time|read|comm?ents?)$/i;

  function tagRows(tags) {
    var out = [], loose = [];
    O.pairs(tags).forEach(function (p) {
      var key = String(p[0]);
      var vals = [];
      O.pairs(p[1]).forEach(function (q) {
        var t = O.leafTitle(q[1]);
        if (t) vals.push(t);
      });
      if (!vals.length && typeof p[1] === 'string') vals.push(p[1]);
      if (!vals.length) return;
      if (/^\d+$/.test(key)) { loose = loose.concat(vals); return; }
      if (TAG_SKIP.test(key)) return;
      if (vals.every(function (v) { return /^[\d.,]+$/.test(v); })) return;
      out.push({ k: key, v: vals });
    });
    if (loose.length) out.push({ k: 'Tags', v: loose });
    return out;
  }

  function backHome() {
    O.S.detail = null;
    O.S.chFilter = '';
    O.S.descOpen = false;
    if (typeof O.closeDetail === 'function') O.closeDetail();
  }

  return {
    TAG_SKIP: TAG_SKIP,
    backHome: backHome,
    countOf: countOf,
    decorate: decorate,
    decorateSections: decorateSections,
    doSearch: doSearch,
    loadCat: loadCat,
    loadExplore: loadExplore,
    openComic: openComic,
    pageTo: pageTo,
    settled: settled,
    tagRows: tagRows
  };
};
