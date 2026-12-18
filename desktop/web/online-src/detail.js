/** 在线源子模块：detail.js（从 online-src.js 拆分）：详情渲染 / 章节阅读 / 仓库安装 / 进入退出。 */
window.MHONLINE_DETAIL = function (O) {
  'use strict';
  function renderDetail() {
    var d = O.S.detail || {};
    var list = d.chList || [];
    var tags = O.tagRows(d.tags);
    var b = O.bodyEl();
    var metaBits = [];
    if (d.subtitle || d.subTitle) metaBits.push(d.subtitle || d.subTitle);
    if (d.uploader) metaBits.push(d.uploader);
    if (d.updateTime) metaBits.push(d.updateTime);
    if (d.maxPage) metaBits.push(d.maxPage + ' 页');
    if (list.length) metaBits.push(list.length + ' 话');

    b.innerHTML = '<div class="ondetail">'
      + '<div class="ondbar">'
      + '<button class="ghost small" type="button" id="onBack">← 返回</button>'
      + '<span class="sp"></span>'
      + '<button class="ghost small" type="button" id="onDSrc">换个源</button>'
      + '</div>'
      + '<div class="ondtop">'
      + '<div class="ondcover"><img id="onDCover" class="skel" alt=""></div>'
      + '<div class="ondinfo">'
      + '<h3>' + O.esc0(d.title || '（没有书名）') + '</h3>'
      + '<p class="ondmeta">' + O.esc0(metaBits.filter(Boolean).join(' · ')) + '</p>'
 /*：标签**可点即搜**（「这些标签可点击搜索跳转搜索框」）。
         原来一行只显示前 3 个、后面接 `+N` 文字，用户根本不知道能点。
         现在每个值是一颗 chip，点了就把这个词丢进搜索框重新搜。
         值多的行默认收 6 颗 + 「+N」展开，不然 Tags 十几项会把详情页顶出两屏。 */
      + (tags.length ? '<div class="ondtags">' + tags.map(function (t) {
        var open = !!(d.__tagOpen && d.__tagOpen[t.k]);
        var show = open ? t.v : t.v.slice(0, 6);
        return '<div class="ondtag"><i>' + O.esc0(t.k) + '</i>'
          + '<span class="ondtagvs">' + show.map(function (v) {
            return '<button class="ondtagv" type="button" data-q="' + O.esc0(v) + '"'
              + ' title="搜「' + O.esc0(v) + '」">' + O.esc0(v) + '</button>';
          }).join('')
          + (t.v.length > 6 && !open
            ? '<button class="ondtagv ontagmore" type="button" data-tagmore="' + O.esc0(t.k) + '">'
              + '+' + (t.v.length - 6) + '</button>'
            : '')
          + '</span></div>';
      }).join('') + '</div>' : '')
      + (d.description ? '<p class="onddesc">' + O.esc0(d.description) + '</p>' : '')
      + '<div class="ondacts">'
      + (d.single
        ? '<button class="primary" type="button" id="onReadOne">开始阅读</button>'
          + '<span class="on-tip">这一本没有分话，点开就是全部页。</span>'
        : (list.length ? '<button class="primary" type="button" id="onReadFirst">从第 1 话开始</button>' : ''))
      + '</div></div></div>'
      + (list.length
        ? '<div class="onsechead"><b>章节</b><span class="on-sub">' + list.length + ' 话</span></div>'
          + '<div class="onchs">' + list.map(function (c, i) {
            return '<button type="button" class="onch" data-e="' + O.esc0(c.id) + '"'
              + ' title="' + O.esc0(c.title) + '"><i>' + (i + 1) + '</i>'
              + '<span>' + O.esc0(c.title || ('第 ' + (i + 1) + ' 话')) + '</span></button>';
          }).join('') + '</div>'
        : (d.single ? '' : '<p class="on-tip">这个源没给章节，也没有单卷阅读接口。</p>'))
      + '</div>';

    document.getElementById('onBack').onclick = O.backHome;
    document.getElementById('onDSrc').onclick = O.pickSourceModal;
    var first = document.getElementById('onReadFirst');
    if (first) first.onclick = function () { readChapter(list[0].id); };
    var one = document.getElementById('onReadOne');
    if (one) one.onclick = function () { readChapter(null); };
    b.querySelectorAll('.onch').forEach(function (el) {
      el.onclick = function () { readChapter(el.getAttribute('data-e')); };
    });
 /* 标签 → 搜索。统一走 doSearch：它已经负责「填 S.q → 重画顶栏输入框
       → 出结果页」，这里不再自己拼一套。 */
    b.querySelectorAll('.ondtagv[data-q]').forEach(function (el) {
      el.onclick = function () {
        var q = el.getAttribute('data-q');
        if (!q) return;
        O.doSearch(q);
        /* 搜索框在顶栏，桌面端把光标放过去提示已切到结果；移动端不主动呼出键盘挡住结果 */
        if (!(document.body && document.body.classList.contains('mh-mobile'))) {
          setTimeout(function () {
            var inp = document.getElementById('onQ');
            if (inp) { inp.focus(); inp.select(); }
          }, 40);
        }
      };
    });
    b.querySelectorAll('[data-tagmore]').forEach(function (el) {
      el.onclick = function () {
        var k = el.getAttribute('data-tagmore');
        var d2 = O.S.detail || {};
        d2.__tagOpen = d2.__tagOpen || {};
        d2.__tagOpen[k] = 1;
        O.S.detail = d2;
        /* 详情页很长，重画会跳回顶部 —— 先记滚动位置再还回去 */
        var sc = (O.bodyEl() || {}).scrollTop || window.scrollY || 0;
        renderDetail();
        setTimeout(function () {
          var bb = O.bodyEl();
          if (bb) bb.scrollTop = sc; else window.scrollTo(0, sc);
        }, 0);
      };
    });
    paintDetailCover();
  }

  /* 详情页封面（2.5.17b）
     renderDetail 每次都重建 <img id="onDCover">，地址必须重新喂。
     以前只有 openComic 里那一处赋值 —— 从阅读器退回来（onClose → renderDetail）
     封面就是一片空白。这里带缓存：
     取过一次就记在 S.detail.coverUrl，重绘直接秒出，不再打一次源站。 */
  function paintDetailCover() {
    var d = O.S.detail || {};
    var img = document.getElementById('onDCover');
    if (!img) return;
    if (d.coverUrl) { img.src = d.coverUrl; return; }
    O.coverUrl({ id: (d.id !== undefined) ? d.id : d.__id,
               cover: d.cover, thumbnail: d.thumbnail })
      .then(function (u) {
        if (!u) return;
        d.coverUrl = u;
        var el = document.getElementById('onDCover');
        if (el) el.src = u;
      })
      .catch(function () { /* 封面取不到不影响正文 */ });
  }

  // ---------------- 阅读 ----------------
  /* 一页的最终配置。三件事必须一起做，少一件就"官方能看、这里白屏"：
       1. onImageLoad 可能是 async（ccc/picacg/ehentai）；
       2. 有的只给 headers 不给 url（漫画柜的 Referer）—— url 仍是原地址；
       3. ehentai 靠 nl 串下一页，必须按顺序把上一页返回的 nl 传下去。 */
  function imageCfg(raw, comicId, epId, nl) {
    var c = O.S.inst && O.S.inst.comic;
    if (!c || typeof c.onImageLoad !== 'function') {
      return Promise.resolve({ url: raw, headers: {} });
    }
    try {
      return Promise.resolve(c.onImageLoad(raw, comicId, epId, nl)).then(function (cfg) {
        cfg = cfg || {};
        /* ⚠ 2.5.21b：`modifyImage` 必须一起带出来。
           上一版这里只挑 url / headers / nl / onResponse，把 modifyImage 丢了，
           于是下面 `cfg.modifyImage` 永远是 undefined，page.reorder 从没设上 ——
           禁漫天堂的图根本没重排，屏幕上还是切块错位的原图
           。 */
        return { url: cfg.url || raw, headers: cfg.headers || {},
                 nl: cfg.nl || '', onResponse: cfg.onResponse,
                 modifyImage: cfg.modifyImage };
      }).catch(function () {
        // 单张配不出来就退回直连：整章不能因为一张配置炸掉
        return { url: raw, headers: {} };
      });
    } catch (e) {
      return Promise.resolve({ url: raw, headers: {} });
    }
  }

 /* 打开阅读器（重写）
     ---------------------------------------------------------------------------
     用户：「这些在线源阅读的你用我都阅读器不就行了吗？这是什么很难的事情吗。」

     以前这里自己搭了个 #onReader 浮层：一条顶栏 + 一列 <img>，没有缩放 / 双页 /
     进度条 / 快捷键 / 全屏。现在只做一件事 —— 把这一话解析成页数组，交给内置
     阅读器（reader.js 的 readerOpenRemote）。皮的、交互的、缓存的、解密的都在那边。

     页对象三件事：
       ck      —— 源 key|漫画 id|话 id|页号，缓存键。源站地址带签名，不能拿 URL 当 key
       resolve —— 现算地址（onImageLoad 可能是异步的，还要塞 Referer / UA）
       decrypt —— ccc 那种整段 AES 的图，在 JS 里解完再交给 <img>
     nl 链（ehentai）必须按顺序，交给阅读器的 serial 开关串起来。 */
  function readChapter(epKey) {
    O.setErr('');
    var d = O.S.detail || {};
    var id = (d.id !== undefined) ? d.id : d.__id;
    var key = (epKey === undefined) ? null : epKey;
    var ch = (d.chList || []).filter(function (c) { return String(c.id) === String(key); })[0];
    var srcKey = O.S.cur;
    O.S.ep = key;
    O.S.readTitle = (d.title || '') + (ch ? ' · ' + ch.title : '');
    var inst = O.S.inst;
    if (!inst || !inst.comic) return;
    toast('正在取这一话…', 1200);

    Promise.resolve(inst.comic.loadEp(id, key)).then(function (r) {
      var imgs = (r && r.images) || [];
      if (!imgs.length) throw new Error('这一话没有图');
      var fn = inst.comic.onImageLoad;
      var chained = typeof fn === 'function' && fn.length >= 4;
      var nl = '';
      var pages = imgs.map(function (raw, i) {
        var page = {
          ck: [srcKey, id, key == null ? '' : key, i].join('|'),
          url: '',
          resolve: function () {
            return imageCfg(raw, id, key, chained ? nl : '').then(function (cfg) {
              if (chained && cfg.nl) nl = cfg.nl;
              /* 整段加密的图（ccc）：把源的 onResponse 挂给阅读器，它在 fetch
                 回字节之后、交给 <img> 之前调一次。没有这个字段就是直通。 */
              if (typeof cfg.onResponse === 'function') page.decrypt = cfg.onResponse;
              /* 禁漫天堂的防爬切块：源给的是 `modifyImage` 一整段 JS（给 VeneraNext
                 的 Image 对象用的），我们只取里面的 num，按"竖向切 num 块、倒序重排"
                 自己算（见 reader.js 的 readerReorder）。不处理的话图能下回来但是花的。 */
              if (cfg.modifyImage) {
                var mm = /const\s+num\s*=\s*(\d+)/.exec(String(cfg.modifyImage));
                if (mm) page.reorder = Number(mm[1]);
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
      readerOpenRemote({
        key: 'online:' + [srcKey, id, key == null ? '' : key].join('|'),
        title: O.S.readTitle,
        pages: pages,
        serial: chained,
        /* 关掉阅读器回详情页 —— 用户就是从那里点进来的，别把他踢回书架 */
        onClose: function () { if (O.S.detail) renderDetail(); }
      });
    }).catch(function (e) {
      O.setErr('这一话取不回来：' + (e && e.message ? e.message : e));
    });
  }


  // ---------------- 添加源（弹层） ----------------
  /* 以前把 #onBody 整页换成了一个 onaddbox 表单，脱离全站弹层体系。
     现在统一走 .modal（与选源面板 / 账号设置同一套外壳）：输入地址、仓库挑源
     都在同一个弹层里完成，关掉就回到在线源首页，不再有第二套"页面"。 */
  function showAdd() {
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    var repo = null;
    var err = '';
    var busy = false;
    var escPop = null;
    document.body.appendChild(wrap);

    function close() {
      if (escPop) { escPop(); escPop = null; }
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;

    function paint() {
      var items = (repo && repo.items) || [];
      var inRepo = items.length > 0;
      wrap.innerHTML = '<div class="modalbox" style="width:min(560px,92vw)">'
        + '<div class="mhead"><b>' + (inRepo ? '仓库里有 ' + items.length + ' 个源' : '添加源') + '</b>'
        + '<button class="ghost small" type="button" data-v="no">' + (inRepo ? '关闭' : '取消') + '</button></div>'
        + '<div class="mbody">'
        + (inRepo
          ? '<p class="on-tip">点哪个装哪个。不装的不会下载。</p>'
            + '<div class="onrepolist">' + items.map(function (it) {
              return '<button type="button" class="onrepo" data-u="' + O.esc0(it.url) + '">'
                + '<b>' + O.esc0(it.name) + '</b>'
                + '<span>' + O.esc0(it.key) + (it.version ? ' · ' + O.esc0(it.version) : '') + '</span>'
                + (it.description ? '<em>' + O.esc0(it.description) + '</em>' : '')
                + '</button>';
            }).join('') + '</div>'
            + '<p class="on-tip onadd-err" id="onAddErr"' + (err ? '' : ' hidden') + '>' + O.esc0(err) + '</p>'
            + '<div class="onaddacts onaddfoot">'
            + '<button class="ghost small" type="button" data-v="back">返回</button>'
            + '</div>'
          : '<p class="on-tip">粘源仓库的 <code>index.json</code> 地址，会列出里面所有源让你挑；'
            + '粘单个 <code>.js</code> 地址就直接装一个。</p>'
            + '<input id="onUrl" class="onadd-url" type="text" inputmode="url" placeholder="https://…/index.json"'
            + ' autocomplete="off" spellcheck="false">'
            + '<p class="on-tip onadd-err" id="onAddErr"' + (err ? '' : ' hidden') + '>' + O.esc0(err) + '</p>'
            + '<div class="onaddacts onaddfoot">'
            + '<button class="primary small" type="button" id="onDo"' + (busy ? ' disabled' : '') + '>'
            + (busy ? '导入中…' : '导入') + '</button>'
            + '<button class="ghost small" type="button" data-v="no">取消</button>'
            + '</div>')
        + '</div></div>';
      var no = wrap.querySelector('[data-v="no"]');
      if (no) no.onclick = close;
      var back = wrap.querySelector('[data-v="back"]');
      if (back) back.onclick = function () { repo = null; err = ''; paint(); };
      var doBtn = wrap.querySelector('#onDo');
      if (doBtn) doBtn.onclick = function () {
        var inp = wrap.querySelector('#onUrl');
        var u = ((inp && inp.value) || '').trim();
        if (!u) { err = '先粘一个地址'; paint(); return; }
        install(u);
      };
      var inp = wrap.querySelector('#onUrl');
      if (inp) {
        inp.onkeydown = function (e) {
          if (e.key !== 'Enter' || e.isComposing) return;
          e.preventDefault();
          var u = inp.value.trim();
          if (!u) { err = '先粘一个地址'; paint(); return; }
          install(u);
        };
        setTimeout(function () { if (wrap.parentNode) inp.focus(); }, 30);
      }
      wrap.querySelectorAll('.onrepo').forEach(function (el) {
        el.onclick = function () {
          if (busy) return;
          el.classList.add('on');
          install(el.getAttribute('data-u'));
        };
      });
    }

    function install(url) {
      if (busy) return;
      busy = true; err = '';
      var doBtn = wrap.querySelector('#onDo');
      if (doBtn) { doBtn.disabled = true; doBtn.textContent = '导入中…'; }
      post('/api/online/install', { url: url }).then(function (r) {
        busy = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) {
          err = (r && r.error) || '导入失败';
          paint();
          return;
        }
        if (r.repo) { repo = r; paint(); return; }
        close();
        refresh().then(function () { pickSource(r.item.key); });
      }).catch(function (e) {
        busy = false;
        if (!wrap.parentNode) return;
        err = '导入失败：' + ((e && e.message) || e);
        paint();
      });
    }

    paint();
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
  }

  // ---------------- 状态转移 ----------------
  function loadInst(key) {
    if (O.S.inst) return Promise.resolve(O.S.inst);
    var meta = O.S.sources.filter(function (s) { return s.key === key; })[0];
    if (!meta) return Promise.reject(new Error('没有这个源'));
    /* 脚本和小账本一起取：源在 init 里就会 loadData('token')，
       先拿脚本后补数据的话，第一次搜索一定是"未登录"。 */
    return Promise.all([
      api('/api/online/src?key=' + encodeURIComponent(key)),
      api('/api/online/data?key=' + encodeURIComponent(key)).catch(function () {
        return { ok: false, data: {} };   // 账本读不到不该拦着看漫画
      })
    ]).then(function (rs) {
      var r = rs[0];
      if (!r || r.ok === false) throw new Error((r && r.error) || '脚本取不回来');
      var inst = O.instantiate(key, r.js, meta, (rs[1] && rs[1].data) || {});
      /* ★ 2.5.17b：中途换源了就**丢弃这份结果**。
         源脚本是异步加载的：从「拷贝漫画」切到「MangaDex」时，前者的 Promise
         可能后到，把 S.inst 覆盖成拷贝漫画的实例 —— 界面上顶着 "MangaDex" 的
         名字，数据和 id 全是拷贝漫画的。日志里
         `api.mangadex.org/manga//manga/chulianmigong-...` 就是这么来的：
         MangaDex 的 loadInfo 配着拷贝漫画的路径 id。 */
      if (String(O.S.cur) !== String(key)) return inst;
      O.S.inst = inst;
      // 等 init 完成（jm：拉域名表）。12 秒还没完就放行 —— 源自己在用时再报。
      var job = inst.__initJob;
      if (!job) return inst;
      return Promise.race([
        job.then(function () { return O.S.inst; }),
        new Promise(function (res) {
          setTimeout(function () { return res(O.S.inst); }, 12000);
        })
      ]);
    });
  }

  function refresh() {
 /* 先把「上次用的源 / 默认源 / 源顺序」读回来，再拉源列表。
       顺序也要用上，所以这里不能只是赋值。 */
    return O.uiLoad().then(function () {
      return api('/api/online/sources');
    }).then(function (r) {
      O.S.sources = O.uiOrdered((r && r.sources) || []);
      O.S.loaded = true;
      if (!O.S.cur && O.S.sources.length) {
        /* 上次用的源还在就用它；不在了退到「默认」；再不行用第一个 */
        var want = [(O.uiRow && O.uiRow.cur) || '', (O.uiRow && O.uiRow.def) || ''];
        var hit = want.filter(function (k) {
          return k && O.S.sources.some(function (s) { return s.key === k; });
        })[0];
 /* ★ （「在线默认源为拷贝漫画，首次进入在线源也是打开这个源」）：
           没设过「默认源」也没用过的新装，直接进拷贝漫画；用户选过的一律照旧（hit 优先）。 */
        var dflt = O.S.sources.filter(function (s) { return s.key === 'copy_manga'; })[0];
        O.S.cur = hit || (dflt ? 'copy_manga' : O.S.sources[0].key);
      }
      return r;
    });
  }

  function pickSource(key) {
    O.S.cur = key;
    /* 世代号递增：上一个源还没回来的探索/分类/搜索/详情请求回来时会被丢弃（见 flow.js）。 */
    O.S.flowGen = (O.S.flowGen || 0) + 1;
    O.uiSave({ cur: key });        /*：下次启动还进这个源 */
    O.S.inst = null;
    O.S.view = null;
    O.S.cache = {};
    O.S.covers = {};
    O.S.tab = 0;
    O.S.expand = {};
    O.S.catOpen = false;
    O.S.q = '';
    O.S.countText = '';
    O.setErr('');
    return O.withTimeout(loadInst(key), 20000, '这个源').then(function () {
      O.renderHome();
      O.loadExplore(false);     // 进门就有内容 —— 一进来只有搜索框是上一版最大的错
    }).catch(function (e) {
      O.setErr('这个源加载失败：' + ((e && e.message) || e));
      O.renderHome();
    });
  }

  // ---------------- 进出 ----------------
  function enter() {
    O.S.on = true;
    var sec = document.getElementById('tab-lib');
    if (sec) sec.classList.add('onlinemode');
    var p = O.pane();
    if (p) p.hidden = false;
    // 顶上那枚库标签改成「在线源」，不然用户不知道自己在哪一层
    var nm = document.getElementById('libStoreName');
    if (nm) nm.textContent = '在线源';
    /* 2026-11-26：加载态也要有返回条。以前这里直接
       `bodyEl().innerHTML = '<p>读取源列表…</p>'` —— 工具条（含唯一的「返回书架」）
       被一起擦掉，请求一慢就整层出不去（用户截图：回不到漫画）。 */
    O.renderLoading('正在读取源列表…');
    O.setErr('');
    /* 15 秒硬超时：源列表是本机文件，正常几十毫秒；到这个数就是有东西卡住了，
       给人一条明确的路，不让人对着三点干等。 */
    O.withTimeout(refresh(), 15000, '源列表')
      .then(function () {
        if (!O.S.on) return;
        O.renderHome();
        if (O.S.cur && !O.S.view) {
          loadInst(O.S.cur).then(function () { return O.loadExplore(false); })
            .catch(function (e) {
              if (!O.S.on) return;
              O.setErr('这个源加载失败：' + ((e && e.message) || e));
              O.renderHome();
            });
        }
      })
      .catch(function (e) {
        if (!O.S.on) return;
        var msg = (e && e.message) || String(e);
        /* 错误只在一处说：卡片里已经有标题和原因，顶部再挂一条红条就是重复
           （最烦"同一个意思画两遍"）。 */
        O.setErr('');
        O.renderFail('读不到源列表', msg, enter);
      });
  }

  function leave() {
    O.S.on = false;
    O.S.detail = null;
    O.S.favOpen = false;
    O.S.catOpen = false;
    O.setErr('');
    var sec = document.getElementById('tab-lib');
    if (sec) sec.classList.remove('onlinemode');
    var p = O.pane();
    if (p) p.hidden = true;
    if (typeof window.syncStoreBtn === 'function') window.syncStoreBtn();
    if (window.__mhLibDirty && typeof renderLibrary === 'function') {
      window.__mhLibDirty = false;
      renderLibrary();
    }
  }

 /* Esc 分层退出：阅读器 → 详情页 → 首页。
     以前只拦了自建阅读浮层，详情页按 Esc 什么都不发生 —— 
     「详情页按 esc 无法返回」就是这条。阅读器自己有一套 keydown（它 open 时
     会先吃掉 Esc 并关掉自己），所以这里看到它还开着就直接让路。 */
  document.addEventListener('keydown', function (e) {
    if (!O.S.on || e.key !== 'Escape') return;
    if (document.getElementById('readerLayer') && window.readerState && window.readerState.open) return;
    if (O.S.favOpen) {
      e.stopPropagation();
      e.preventDefault();
      O.S.favOpen = false;
      O.renderHome();
      return;
    }
    if (!O.S.detail) {
      /* 首页（没有详情）按 Esc = 回书架，与详情页 / 收藏页同一套分层。 */
      e.stopPropagation();
      e.preventDefault();
      leave();
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    O.S.detail = null;
    O.renderHome();
  }, true);

  return { enter: enter, imageCfg: imageCfg, leave: leave, loadInst: loadInst, paintDetailCover: paintDetailCover, pickSource: pickSource, readChapter: readChapter, refresh: refresh, renderDetail: renderDetail, showAdd: showAdd };
};
