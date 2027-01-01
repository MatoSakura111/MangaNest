/* 在线源收藏：存储 / 封面自愈 / 更新检查。
 * 从 online-src.js 拆出；状态和网络函数由 online-src.js 注入，避免复制第二份。
 */
window.ONLINE_FAV = function (deps) {
  'use strict';

  var S = deps.S, api = deps.api, post = deps.post;
  var renderHome = deps.renderHome, loadInst = deps.loadInst;
  var coverSpec = deps.coverSpec, flatChapters = deps.flatChapters;
  var toast = deps.toast;

  /* ---- 收藏（存后端）------------------------------------------------------
     在线源最缺的不是按钮数量，是"看到一本想留着，下次不用重搜"。源站的收藏
     要么要登录、要么跟账号走，这里存自己的。

     ⚠ **必须走后端**：桌面壳的 WebView 使用 private_mode，localStorage
     每次启动都是空的。收藏落 `/api/online/data?key=__mh_fav`，
     localStorage 只当首帧缓存；第一次拉到空后端时把本机缓存推上去。 */
  var FAV_LS = 'mhOnlineFav';
  var FAV_KEY = '__mh_fav';
  var favCache = null;
  var favLoaded = false;
  var favPushTimer = 0;

  function favAll() {
    if (favCache) return favCache;
    try { favCache = JSON.parse(localStorage.getItem(FAV_LS) || '{}') || {}; } catch (e) { favCache = {}; }
    favPull();
    return favCache;
  }

  /* 先把本机那份画出来，后端回来了再换掉 —— 收藏是"看一眼就有"的东西，
     不该等一次 HTTP 才显示星星。 */
  function favPull() {
    if (favLoaded) return;
    favLoaded = true;
    api('/api/online/data?key=' + encodeURIComponent(FAV_KEY)).then(function (r) {
      var got = (r && r.data) || {};
      var local = favCache || {};
      if (!Object.keys(got).length && Object.keys(local).length) {
        favSave();                  // 后端还是空的：把本机旧收藏迁上去
        return;
      }
      favCache = got;
      try { localStorage.setItem(FAV_LS, JSON.stringify(got)); } catch (e) { /* 写不进就算了，后端才是真源 */ }
 /*：老收藏存的是源站地址，早就过期了。先记下来，**等用户真的打开
         收藏页**再去问详情 —— 在首页就朝源站打一堆 loadInfo，等于白花流量。 */
      favNeedFix = Object.keys(got).filter(function (k) { return favNeedsFix(got[k], true); });
      if (S.favOpen) { favFixAll(); renderHome(); }
    }).catch(function () {
      favLoaded = false;            // 下一次渲染再试；不把"拉失败"当成"没有收藏"
    });
  }

  function favSave() {
    try { localStorage.setItem(FAV_LS, JSON.stringify(favCache || {})); } catch (e) { }
    if (favPushTimer) clearTimeout(favPushTimer);
    favPushTimer = setTimeout(function () {
      favPushTimer = 0;
      post('/api/online/data', { key: FAV_KEY, data: favCache || {} }).catch(function () {
        /* 这一次没写进去：本地缓存已经更新，下次改动会再推一遍 */
      });
    }, 200);
  }

  function favKey(src, id) { return String(src) + '#' + String(id); }
  function favNeedsFix(f, sameSrc) {
    return !!(f && f.id != null && f.s && (!sameSrc || f.s === S.cur)
      && !(f.cover && String(f.cover).indexOf('/api/online/favcover') === 0));
  }

  function favHas(id) { return !!favAll()[favKey(S.cur, id)]; }

 /*：收藏**按源独立**（「收藏居然是所有漫画源的，我要求每个源独立收藏」）。
     工具条上的数字、收藏页的列表都只算当前源；换源就换一套收藏。
     ⚠ 存储仍是同一份 kv（key 里带源），别按源拆文件 —— 换源不该丢数据。 */
  function favFiltered(allSources) {
    var all = favAll();
    return Object.keys(all).map(function (k) { return all[k]; })
      .filter(function (f) {
        if (!f || f.id == null) return false;
        return allSources ? true : (String(f.s) === String(S.cur));
      });
  }
  function favCount(allSources) {
    return favFiltered(allSources).length;
  }

  function favList(allSources) {
    return favFiltered(allSources).sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  }

 /* 收藏封面：**后端取图、存成本机文件**，前端只存一个稳定地址。
     为什么不用 canvas：封面要么跨域（canvas 被污染）、要么带 Referer/UA
 （`<img>` 能显示、`toDataURL` 直接抛错）—— -三版都栽在这里。
     取图本来就在后端做（online.image），这里只把结果按收藏 key 存一份。 */
  function favSaveCover(key, spec) {
    if (!spec || !spec.url) return;
    post('/api/online/favcover', {
      key: key, url: spec.url,
      referer: spec.referer || '', headers: spec.headers || {}
    }).then(function (r) {
      if (!r || r.ok === false) return;
      var it = favAll()[key];
      if (!it) return;                       // 存图期间被取消收藏了
      it.cover = r.url;                      // /api/online/favcover?key=…
      favSave();
      if (S.favOpen) renderHome();
    }).catch(function () {
      /* 这一次没存上：下次打开收藏页会再试（cover 还是旧地址 / 空） */
    });
  }

  var favInstCache = {};
  var favFixBusy = {};
  var favNeedFix = [];

  function favInst(key) {
    if (favInstCache[key]) return Promise.resolve(favInstCache[key]);
    return loadInst(key).then(function (inst) {
      if (inst) favInstCache[key] = inst;
      return inst;
    });
  }

  function favInfoOf(inst, id) {
    if (!inst || !inst.comic || typeof inst.comic.loadInfo !== 'function') {
      throw new Error('这个源没有详情接口');
    }
    return Promise.resolve(inst.comic.loadInfo(id));
  }

  function favRefreshCover(srcKey, id, key) {
    if (favFixBusy[key]) return;
    favFixBusy[key] = 1;
    favInst(srcKey).then(function (inst) {
      return favInfoOf(inst, id).then(function (info) {
        return coverSpec(inst, info || {}, id);
      }).then(function (spec) {
        if (!spec || !spec.url) throw new Error('详情里没有封面');
        favSaveCover(key, spec);
        delete favFixBusy[key];
      });
    }).catch(function () {
      delete favFixBusy[key];
    });
  }

  /** 把老收藏的封面补成本机图（一次最多 6 本；其余下次打开收藏页继续）。 */
  function favFixAll() {
    if (!favNeedFix.length) return;
    var got = favAll();
    var fix = 0;
    favNeedFix.forEach(function (k) {
      var f = got[k];
      if (!favNeedsFix(f, false) || fix >= 6) return;
      fix++;
      favRefreshCover(f.s, f.id, k);
    });
    favNeedFix = [];
  }

  function favToggle(c) {
    if (!c || c.id == null) return false;
    var all = favAll();
    var k = favKey(S.cur, c.id);
    if (all[k]) delete all[k];
    else {
      all[k] = { s: S.cur, id: c.id, title: c.title || '', sub: c.subtitle || '',
                 cover: c.__cover || '', at: Date.now() };
      coverSpec(S.inst, c, c.id).then(function (spec) { favSaveCover(k, spec); });
    }
    favSave();
    return !!all[k];
  }

 /* 收藏夹更新检查
     收藏原来只能"存着"，没有任何"它更新了没有"的信息。这里逐个源问一次
     `comic.loadInfo`，比**章节数**：第一次只记基线（不报更新），之后多了才标 +N。

     为什么不做后台定时：源站限流 / 登录态过期 / 一开软件就几十个请求，
     对一个人的书架来说全是副作用。手动点一下，知道结果就够了。
     ⚠ 一次最多查 12 本：`loadInst` 要等源 `init()`，最坏 12 秒一本。 */
  var FAV_CHK_MAX = 12;

  function checkFavs() {
    var list = favList();
    if (!list.length) return toast('收藏还是空的', 3000);
    var todo = list.slice(0, FAV_CHK_MAX);
    var btn = document.getElementById('onFavCheck');
    var btnText0 = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '检查中 0/' + todo.length; }
    /* 不改全局 S.inst：用局部实例缓存逐个取源实例（当前源命中已加载实例，跨源只读实例化，
       且 loadInst 只在 key===当前源时才写 S.inst），避免检查期间任何并发操作读到 S.inst==null，
       也不会在结束时把用户新选的源/界面覆盖回去。 */
    var gen0 = S.flowGen || 0;
    var cur0 = S.cur;
    var instCache = {};
    function readInst(key) {
      if (instCache[key]) return Promise.resolve(instCache[key]);
      return Promise.resolve(loadInst(key)).then(function (inst) {
        return window.DedupD2 ? window.DedupD2.waitInit(inst) : inst;
      }).then(function (inst) {
        if (inst) instCache[key] = inst;
        return inst;
      });
    }
    var i = 0, up = 0, fail = 0;

    function tick() {
      if (i >= todo.length) {
        favSave();
        /* 结束回调：先校验流程代次、当前源与当前视图（仍停留在收藏页、未打开详情）再决定
           是否重绘首页；否则用户已切走，重绘会覆盖其新界面。 */
        var stillFav = !!S.favOpen && !S.detail
          && (S.flowGen || 0) === gen0 && String(S.cur) === String(cur0);
        /* 只恢复仍挂在页面上的检查按钮，避免它一直停在禁用态；已被重渲染替换的按钮无需处理。 */
        if (btn && btn.isConnected !== false) {
          btn.disabled = false;
          if (btnText0) btn.textContent = btnText0;
        }
        if (stillFav) renderHome();
        toast(up ? (up + ' 本有新章节')
          : (fail ? ('没查到更新（' + fail + ' 本源站没回话）') : '没有更新'),
          fail ? 6000 : 4000);
        return;
      }
      var f = todo[i++];
      if (btn) btn.textContent = '检查中 ' + i + '/' + todo.length;
      readInst(f.s).then(function (inst) {
        return favInfoOf(inst, f.id).then(function (info) {
          var n = flatChapters(info && info.chapters).length;
          if (!n) return;                 // 单卷本没有章节：别拿 0 当"更新"
          var had = Number(f.n) || 0;
          if (!had) f.n = n;              // 第一次 = 记基线
          else if (n > had) { f.up = n - had; f.n = n; up++; }
          else { f.up = 0; f.n = n; }
          f.chk = Date.now();
        });
      }).catch(function () {
        f.chk = Date.now();
        f.err = 1;
        fail++;
      }).then(tick);
    }
    tick();
  }

  function reset() {
    favCache = null;
    favLoaded = false;
  }

  return {
    all: favAll, pull: favPull, save: favSave, key: favKey, has: favHas,
    count: favCount, list: favList, saveCover: favSaveCover,
    inst: favInst, refreshCover: favRefreshCover, fixAll: favFixAll,
    toggle: favToggle, check: checkFavs, reset: reset
  };
};
