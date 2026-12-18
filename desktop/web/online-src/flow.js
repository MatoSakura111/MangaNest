/** 在线源子模块：flow.js（从 online-src.js 拆分）：探索加载 / 分类翻页 / 搜索 / 打开详情。 */
window.MHONLINE_FLOW = function (O) {
  'use strict';
  /* 结果先摆出来、封面后补：一张封面要走一次源站，串行等它整片会"点了没反应"。 */
  function decorate(list) {
    return (list || []).map(function (c) {
      var o = Object.assign({}, c);
      O.S.covers[c.id] = O.coverUrl(c);
      return o;
    });
  }

  function settled(p) { return Promise.resolve(p); }

  /* 世代号：切源（pickSource）时递增。旧源/旧页签的慢请求回来时世代号或源/页签已变，
     结果直接丢弃 —— 否则会把新源的界面盖回上一个源的内容。 */
  function flowStale(gen, cur, tab) {
    if ((O.S.flowGen || 0) !== gen) return true;
    if (cur !== undefined && O.S.cur !== cur) return true;
    if (tab !== undefined && O.S.tab !== tab) return true;
    return false;
  }

  function loadExplore(force) {
    var inst = O.S.inst;
    var ex = (inst && inst.explore) || [];
    var i = O.S.tab || 0;
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
    var key = O.S.cur + '#' + i;
    if (!force && O.S.cache[key]) { O.S.favOpen = false; O.S.view = O.S.cache[key]; O.renderHome(); return; }
    var e = ex[i];
    if (!e) { O.S.favOpen = false; O.S.view = { kind: 'none' }; O.renderHome(); return; }
    O.S.loading = true; O.S.expand = {}; O.S.favOpen = false; O.setErr(''); O.S.countText = ''; O.renderHome();
    /* 四种形态：singlePageWithMultiPart（默认，{分区: Comic[]}）/ multiPartPage /
       multiPageComicList / mixed。默认值写在这里，别散在下面各分支。 */
    var t = e.type || 'singlePageWithMultiPart';
    var job;
    if (t === 'multiPageComicList') {
      /* 两种契约：按页码的 load(1) 和按游标的 loadNext(null)。
         ehentai 只有后者 —— 以前只认 load，整个源在界面上"没有内容"。 */
      if (typeof e.load === 'function') {
        job = settled(e.load(1)).then(function (r) {
          return { kind: 'grid', comics: decorate(r && r.comics), page: 1,
                   maxPage: (r && r.maxPage) || 1, title: e.title };
        });
      } else if (typeof e.loadNext === 'function') {
        job = settled(e.loadNext(null)).then(function (r) {
          return { kind: 'grid', comics: decorate(r && r.comics), page: 1,
                   maxPage: 1, next: (r && r.next) || null, cursor: true, title: e.title };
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
      O.renderHome();
    }).catch(function (err) {
      if (flowStale(gen, cur0, i)) return;
      O.S.loading = false;
      O.S.view = { kind: 'none' };
      O.renderHome();
      O.setErr('这个探索页打不开：' + (err && err.message ? err.message : err));
    });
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

  function pageTo(page) {
    var v = O.S.view || {};
    if (!O.S.inst || !page) return;
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
    var e = ((O.S.inst.explore || [])[O.S.tab || 0]) || null;
    var cc = O.S.inst.categoryComics;
    if (v.cursor) {
      if (!v.next) return;
      O.S.loading = true; O.renderHome();
      settled(e.loadNext(v.next)).then(function (r) {
        if (flowStale(gen, cur0)) return;
        O.S.loading = false;
        O.S.view = { kind: 'grid', comics: decorate(r && r.comics), page: v.page + 1,
                   maxPage: 1, next: (r && r.next) || null, cursor: true, title: v.title };
        O.S.countText = countOf(O.S.view);
        O.renderHome();
      }).catch(function (err) {
        if (flowStale(gen, cur0)) return;
        O.S.loading = false; O.renderHome();
        O.setErr('翻页失败：' + (err && err.message ? err.message : err));
      });
      return;
    }
    if (page < 1 || page > (v.maxPage || 1)) return;
    O.S.loading = true; O.renderHome();
    var job;
    if (v.mode === 'cat') {
      job = settled(cc.load(v.cat, v.param, O.optionsFrom(cc.optionList), page));
    } else if (e && e.load) {
      job = settled(e.load(page));
    } else {
      O.S.loading = false; return;
    }
    job.then(function (r) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = { kind: 'grid', comics: decorate(r && r.comics), page: page,
                 maxPage: (r && r.maxPage) || v.maxPage, title: v.title, mode: v.mode,
                 cat: v.cat, param: v.param };
      O.S.countText = countOf(O.S.view);
      O.renderHome();
    }).catch(function (err) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false; O.renderHome();
      O.setErr('翻页失败：' + (err && err.message ? err.message : err));
    });
  }

  function loadCat(cat, param, page) {
    var cc = O.S.inst && O.S.inst.categoryComics;
    if (!cc || typeof cc.load !== 'function') return O.setErr('这个源没有分类浏览');
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
 /*：没有 param 的分类要传 **null**，不能传空串。
       哔咔的分类是纯字符串（`categories: ["純愛", …]`，没有 target.param），
       源里写的是 `let type = param ?? 'c'` —— 空串不是 nullish，`??` 不会兜底，
       于是拼出 `/comics?page=1&=純愛&s=dd`（参数名是空的），源站直接回 400。
        截图：「分类打不开：Invalid status code: 400」。 */
    var prm = param ? param : null;
    O.S.loading = true; O.S.catOpen = false; O.S.favOpen = false; O.setErr(''); O.renderHome();
    settled(cc.load(cat, prm, O.optionsFrom(cc.optionList), page || 1)).then(function (r) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = { kind: 'grid', comics: decorate(r && r.comics), page: page || 1,
                 maxPage: (r && r.maxPage) || 1, title: cat, mode: 'cat',
                 cat: cat, param: prm };
      O.S.countText = countOf(O.S.view);
      O.renderHome();
    }).catch(function (err) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false; O.renderHome();
      O.setErr('分类打不开：' + (err && err.message ? err.message : err));
    });
  }

  function doSearch(kw) {
    kw = String(kw || '').trim();
    if (!kw) return O.setErr('先打几个字');
    if (!O.S.cur) return O.setErr('先选一个源');
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
    O.setErr('');
    O.S.q = kw;
    /* 从详情页点标签进来时必须先把详情清掉：renderHome 一看到 S.detail 就重画详情页，
 搜索结果根本露不出来。 */
    O.S.detail = null;
    O.S.loading = true; O.S.catOpen = false; O.S.favOpen = false; O.S.countText = ''; O.renderHome();
    O.loadInst(O.S.cur).then(function (inst) {
      return O.runSearch(inst, kw);
    }).then(function (res) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.S.view = { kind: 'grid', comics: decorate(res && res.comics),
                 page: 1, maxPage: (res && res.maxPage) || 1,
                 next: (res && res.next) || null, cursor: !!(res && res.next && !res.maxPage),
                 title: '「' + kw + '」的结果' };
      O.S.countText = countOf(O.S.view);
      O.renderHome();
      if (!O.S.view.comics.length) O.setErr('这个源没搜到东西（也可能它当前被限流/要登录）');
    }).catch(function (e) {
      if (flowStale(gen, cur0)) return;
      O.S.loading = false;
      O.renderHome();
      O.setErr('搜索失败：' + (e && e.message ? e.message : e));
    });
  }

  // ---------------- 详情 ----------------
  /* 打开详情。`read` = 用户直接点了卡片上的「阅读」：单卷本一步到位，
     分话本先落到详情页让他挑章。 */
  function openComic(id, read) {
    if (!O.S.inst) return;
    var gen = O.S.flowGen || 0;
    var cur0 = O.S.cur;
    O.setErr('');
    toast('正在取详情…', 1200);
    Promise.resolve(O.S.inst.comic.loadInfo(id)).then(function (info) {
      if (flowStale(gen, cur0)) return;
      O.S.detail = info || {};
      if (O.S.detail.id === undefined) O.S.detail.__id = id;
      O.S.detail.chList = O.flatChapters(O.S.detail.chapters);
      O.S.detail.single = !O.S.detail.chList.length &&
        typeof O.S.inst.comic.loadEp === 'function';
      O.S.detail.coverUrl = '';
      /* 卡片上的「阅读」= 直接开读：单卷本读全本，分话本读第 1 话。
         想看章节列表就点卡片本体（走详情）。 */
      if (read) {
        O.readChapter(O.S.detail.single ? null : (O.S.detail.chList[0] || {}).id);
        return;
      }
      O.renderDetail();       /* 封面由 renderDetail 自己喂，见 paintDetailCover */
    }).catch(function (e) {
      if (flowStale(gen, cur0)) return;
      O.setErr('详情取不回来：' + (e && e.message ? e.message : e));
    });
  }

 /* 详情页的标签行。：标签要能点着搜，所以这里得先把「不是标签的东西」滤掉，
     否则会出现一颗写着 "12843" 的 chip，点了去搜浏览量。
     · 值是纯数字的 key（jm 的 `View` 浏览数、页数）→ 丢；
     · 数组形式的 tags（ehentai 给的是数组，不是 map）→ 归到一行「Tags」，
       不然 key 会变成 "0"/"1"/"2"，界面上就显示成一行行数字；
     · 已知的非标签字段 → 黑名单。 */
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

  /* 详情页 → 首页：返回按钮和 Esc 走同一条，别一边清 detail 一边不清
     （不清的话下次 renderHome 之后再点 Esc 会对着旧 detail 又跑一遍）。 */
  function backHome() {
    O.S.detail = null;
    O.renderHome();
  }

  return { TAG_SKIP: TAG_SKIP, backHome: backHome, countOf: countOf, decorate: decorate, decorateSections: decorateSections, doSearch: doSearch, loadCat: loadCat, loadExplore: loadExplore, openComic: openComic, pageTo: pageTo, settled: settled, tagRows: tagRows };
};
