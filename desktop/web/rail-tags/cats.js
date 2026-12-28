/** 左栏标签子模块：cats.js（从 rail-tags.js 拆分）：拖动搬家 / 右键菜单 / 分类搬家·删除·改名。 */
window.MHRAILTAGS_CATS = function (RC) {
  'use strict';
  var dragHintEl = null;

 /* ---------------- 拖动搬家 ----------------
     「搬漫画去别的分类…我测试要点击至少四次…你自行降低用户操作麻烦」。
     最省事的动作是**拖**：一次按下-移动-松开，不弹窗、不选下拉。
       · 标签 → 另一个标签 = 整类搬过去（keep:true，分类留着）
       · 标签 → 「全部」 = 搬回库根（不分类）
       · 标签 → 回收站 = 连书一起删（这一条要问一次，因为不可逆） */
  function showDragHint(on) {
    if (!dragHintEl) {
      dragHintEl = document.createElement('div');
      dragHintEl.className = 'rtdraghint';
      dragHintEl.innerHTML = '拖到别的分类 = 搬家<br>拖到「全部」= 不分类<br>拖到回收站 = 删除';
      RC.box.appendChild(dragHintEl);
    }
    dragHintEl.hidden = !on;
  }

  function rtDragMove(from, to) {
    if (!from || from === to) return;
    rtDeleteSend(from, { name: from, moveTo: to, keep: true });
  }

  function chipCount(name) {
    var n = 0;
    Array.prototype.forEach.call(RC.listEl.querySelectorAll('.rtchip[data-cat]'), function (b) {
      if (decodeURIComponent(b.dataset.cat || '') === name) n = Number(b.dataset.n) || 0;
    });
    return n;
  }

  function rtDropOnBin(from) {
    if (!from) return;
    var n = chipCount(from);
    if (!n) return rtDeleteSend(from, { name: from });
    appConfirm('把分类「' + RC.shortName(from) + '」和里面的 ' + n
      + ' 本一起丢进系统回收站？<br>之后能从回收站还原。')
      .then(function (ok) { if (ok) rtDeleteSend(from, { name: from, withBooks: true }); });
  }

 /* ---------------- 右键菜单 ----------------
      第二轮：
       「谁让你搞侧边栏了？我想要的就是右键后出现删除按钮（就像这张图）」
       「注意，分类标签的右键不是我截图里的那么大，那是功能参照！」

     所以走**和书卡右键同一套** `.ctxmenu`（贴鼠标、一行 32px、带线性图标），
     不再开侧边抽屉。"更多操作"进的是**居中弹窗**（照「选一个文件夹」那副模样），
     以后想到新操作就往 RT_MORE 里加一条，别处不用动。 */
  function rtCtxMenu(name, n, x, y) {
    var m = document.getElementById('ctxMenu');
    if (!m) return;
    var pinned = RC.pins().indexOf(name) >= 0;
 /*：删掉「只看这个分类」—— 左键点标签本来就是这件事，右键再给一条
       纯属把同一个动作说两遍（「纯纯幽默重复功能」）。
：「搬到…」上提到这里（原来埋在「更多操作」里，点一次多一层）；
       空分类没有可搬的，直接不出现。 */
    var items = [
      { a: 'pin', icon: 'pin', label: pinned ? '取消常驻' : '常驻到上面' },
      { a: 'rename', icon: 'edit', label: '重命名…' }
    ];
    if (n) items.push({ a: 'move', icon: 'move', label: '搬到别的分类…' });
    items.push({ sep: 1 }, { a: 'more', icon: 'more', label: '更多操作…' },
      { a: 'del', icon: 'trash', label: '删除…', danger: 1 });
    var openMenu = function () {
      m.innerHTML = items.map(function (it) {
        if (it.sep) return '<div class="sep"></div>';
        return '<button type="button" data-rtact="' + it.a + '"'
          + (it.danger ? ' class="danger"' : '') + '>'
          + (window.ICON ? ICON.svg(it.icon, 15) : '')
          + '<span>' + escText(it.label) + '</span></button>';
      }).join('');
      MHMOTION.showMenu(m);
      var w = m.offsetWidth, h = m.offsetHeight;
      m.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 8)) + 'px';
      m.style.top = Math.max(6, Math.min(y, window.innerHeight - h - 8)) + 'px';
      m.__menuAnchor = { x: x, y: y };
      m.onclick = function (ev) {
        var b = ev.target.closest ? ev.target.closest('button[data-rtact]') : null;
        if (!b) return;
        var a = b.dataset.rtact;
        rtCloseCtx();
        if (a === 'pin') return RC.togglePin(name);
        if (a === 'rename') return rtRename(name);
        if (a === 'move') return rtMoveCategory(name, n);
        if (a === 'more') return rtMoreModal(name, n);
        if (a === 'del') return rtDelete(name, n);
      };
    };
    if (window.MHMOTION && MHMOTION.menuRequest) {
      MHMOTION.menuRequest(m, 'rt:' + name, openMenu, function () { rtCloseCtx(); });
    } else {
      openMenu();
    }
  }

  function rtCloseCtx() {
    var m = document.getElementById('ctxMenu');
    if (m) MHMOTION.hideMenu(m);
  }

  /* 「更多操作」弹窗 —— 加一条 = 加一行 + 在下面 onclick 里接一句。
 明确要求：「删除这个分类…」和右键的「删除…」是重复，必须删。
     顺手把「搬到…」也上提到了右键菜单（点一次少一层），这里只剩**右键没有的工具**：
     打开目录 / 复制路径。 */
  var RT_MORE = [
    { a: 'reveal', icon: 'folder', label: '在资源管理器里打开', sub: '定位到这个分类目录', btn: '打开' },
    { a: 'copy', icon: 'copy', label: '复制分类路径', sub: '整个目录的完整路径', btn: '复制' }
  ];

  function rtMoreModal(name, n) {
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modalbox rtmorebox" style="width:min(520px,94vw)">'
      + '<div class="mhead"><b>' + escText(RC.shortName(name)) + ' · 更多操作</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody rtmore">'
      + RT_MORE.map(function (it) {
        return '<div class="dirrow"><i class="rtmorei">'
          + (window.ICON ? ICON.svg(it.icon, 16) : '') + '</i>'
          + '<span><b>' + escText(it.label) + '</b>'
          + '<i>' + escText(it.sub) + '</i></span>'
          + '<button class="ghost small" type="button"'
          + ' data-a="' + it.a + '">' + escText(it.btn) + '</button></div>';
      }).join('')
      + '<p class="hint">以后想到新的分类操作，都加在这里。</p>'
      + '</div></div>';
    document.body.appendChild(wrap);

    var closed = false;
    var escPop = null;
    function close() {
      if (closed) return;
      closed = true;
      if (escPop) { escPop(); escPop = null; }
      MHMOTION.leave(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
    wrap.querySelectorAll('[data-a]').forEach(function (b) {
      b.onclick = async function () {
        var a = b.dataset.a;
        if (a === 'reveal') { close(); rtReveal(name); return; }
        if (a === 'copy') {
          var root = await libRootPath();
          if (!root) return toast('还不知道漫画目录，先去设置里填「本地漫画目录」');
          var p = String(root).replace(/[\\/]+$/, '') + '\\' + name;
          try {
            await navigator.clipboard.writeText(p);
            toast('已复制：' + p, 6000);
          } catch (e) {
            toast('复制不了，路径是：' + p, 7000);
          }
          close();
        }
      };
    });
  }

  /** 漫画库根目录 = `/api/config` 的 mangaRoot，**唯一权威**。
 ⚠ 别从书上推（修）：后端发的书**没有 `root` 字段**，`folder` 是它所在的
     分类目录（`<库根>\<分类>`）。以前这里"条件靠 folder 进来、返回值却只认 root"，
     于是永远返回空 —— 点「打开 / 复制路径」永远弹「还不知道漫画目录」
     。 */
  async function libRootPath() {
    var cfg = null;
    try { cfg = await (window.MHCFG ? MHCFG.get() : api('/api/config')); } catch (e) { cfg = null; }
    cfg = (cfg && cfg.config) || cfg || {};
    if (cfg.mangaRoot) return String(cfg.mangaRoot);
    /* 老宿主没有 /api/config？退一步：后端将来若在书上补 root，这里就能接住。 */
    var b = (typeof LIB !== 'undefined' && LIB && LIB.books) ? LIB.books[0] : null;
    return (b && b.root) ? String(b.root) : '';
  }

  async function rtReveal(name) {
    var root = await libRootPath();
    if (!root) return toast('还不知道漫画目录，先去设置里填「本地漫画目录」');
    var p = String(root).replace(/[\\/]+$/, '') + '\\' + name;
    try {
      var r = await post('/api/reveal', { path: p });
      if (r && r.error) toast(r.error);
    } catch (e) { toast('打开失败：' + ((e && e.message) || e)); }
  }

  /** 分类变了（改名 / 删除）之后的三件事：当前筛选、置顶名单、书单。 */
  function afterCatChange(from, to) {
    if (typeof LIB !== 'undefined' && LIB.category === from) {
      if (LIB.setCategory) LIB.setCategory(to || '');
      if (typeof renderLibCats === 'function') renderLibCats();
      if (typeof renderLibrary === 'function') renderLibrary();
    }
    if (typeof PREF !== 'undefined' && PREF.setPins) {
      var p = RC.pins(), i = p.indexOf(from);
      if (i >= 0) {
        if (to) p[i] = to; else p.splice(i, 1);
        PREF.setPins(p);
      }
    }
    var fi = RC.freshCats().indexOf(from);
    if (fi >= 0) { if (to) RC.freshCats()[fi] = to; else RC.freshCats().splice(fi, 1); }
    RC.setLastKey('');
    if (typeof loadLibrary === 'function') loadLibrary(true);
    RC.render();
  }

 /* ---------------- 分类的搬家 / 删除（重新设计交互） ----------------
      第二轮：
       「搬漫画去别的分类或者删除的时候把漫画搬走（好像都差不多）我测试要点击至少四次…
         你自行降低用户操作麻烦，基本上算是设计一套新的交互方法，当然，主题逻辑保留。」

     对，这两件事本质是同一件：**把书挪到另一个分类**（删不删源目录只是最后一下）。
     所以合并成两个入口，每个入口最多 2 下：

       · 拖：把分类标签拖到另一个标签 = 整类搬过去（不弹窗，松手就搬）；
             拖到「全部」= 搬回库根（不分类）；拖到「回收站」= 连书一起删（问一次）。
       · 点：右键 →「删除…」直接给一张**目标网格**，点哪个分类就搬到哪、随即删掉空目录。
             不再有"单选 → 下拉 → 再点确认"这三层。

     空分类不弹窗：右键 →「删除…」直接删（本来就没东西可丢）。
     离线书没有额外分支：分类就是路径，搬它只是换个文件夹绑定的位置。 */
  async function rtDelete(name, n) {
    if (!n) return rtDeleteSend(name, { name: name });
    var pick = await rtCatDialog(name, n, 'delete');
    if (!pick) return;
    if (pick.purge) return rtDeleteSend(name, { name: name, withBooks: true });
    return rtDeleteSend(name, { name: name, moveTo: pick.to });
  }

  /** 「搬到别的分类」：同一张目标网格，但搬完**分类留着**（变空）。 */
  async function rtMoveCategory(name, n) {
    if (!n) return toast('「' + RC.shortName(name) + '」是空的，没有可搬的书');
    var pick = await rtCatDialog(name, n, 'move');
    if (!pick || pick.purge) return;
    return rtDeleteSend(name, { name: name, moveTo: pick.to, keep: true });
  }

  /** 当前页的完整书单。漫画库用**未合并**的 LIB.books（合并后一套 4 卷只算一条，会少数）；
      上传页用那一页扫出来的 books —— 两边扫的根不一定是同一个。 */
  function catBooks() {
    return (RC.tab() === 'lib' && typeof LIB !== 'undefined' && LIB && LIB.books)
      ? LIB.books : RC.src().books;
  }

  /** 这个分类里有几本、其中几本还没上传（离线）。数不到就退回标签上的 n。 */
  function catStats(name, n) {
    var mine = (catBooks() || []).filter(function (b) { return (b.category || '') === name; });
    var off = mine.filter(function (b) { return b.diskOnly || !b.uploaded; }).length;
    return { n: mine.length || n || 0, off: off };
  }

  /** 可选的搬迁目标：库根 + 除自己以外的所有分类（按名字排，和左栏一致）。 */
  function moveTargets(name) {
    var seen = {}, out = [];
    var push = function (v) {
      if (!v || v === name || seen[v]) return;
      seen[v] = 1; out.push(v);
    };
    RC.cats(RC.src().books).forEach(function (c) { push(c.name); });
    if (typeof LIB !== 'undefined' && LIB) ((LIB.cats) || []).forEach(push);
    RC.freshCats().forEach(push);
    out.sort(function (a, b) { return String(a).localeCompare(String(b), 'zh'); });
    return out;
  }

  /** 目标网格：点一个分类 = 把书搬过去（delete 模式顺带删掉空分类）。
   *  mode = 'delete' | 'move'；返回 {to: '分类名'} / {purge: true} / null（取消）。
   *  ⚠ 这里**没有确认按钮**：点分类本身就是确认。删分类的意图是不要这个分类，
   *    不是不要这些书，所以默认路径永远是"搬"，"连书一起删"单独一条红的。 */
  function rtCatDialog(name, n, mode) {
    var del = mode === 'delete';
    return new Promise(function (resolve) {
      var st = catStats(name, n);
      var counts = {};
      catBooks().forEach(function (b) {
        var c = b.category || '';
        counts[c] = (counts[c] || 0) + 1;
      });
      var ic = function (k, s) { return window.ICON ? ICON.svg(k, s || 15) : ''; };
      var tiles = moveTargets(name).map(function (t) {
        return '<button class="rtgt" type="button" data-to="' + escAttr(t) + '">'
          + '<i class="rtgti">' + ic('folder') + '</i>'
          + '<span class="rtgtn">' + escText(RC.shortName(t)) + '</span>'
          + '<span class="rtgtc">' + (counts[t] ? counts[t] + ' 本' : '空') + '</span></button>';
      }).join('');
      tiles += '<button class="rtgt" type="button" data-to="">'
        + '<i class="rtgti">' + ic('root') + '</i>'
        + '<span class="rtgtn">库根</span><span class="rtgtc">不分类</span></button>'
        + '<button class="rtgt rtgtnew" type="button" data-new="1">'
        + '<i class="rtgti">' + ic('plus') + '</i>'
        + '<span class="rtgtn">新建分类</span><span class="rtgtc">建完就搬</span></button>';

      var wrap = document.createElement('div');
      wrap.className = 'modal rtcatdlg';
      wrap.innerHTML = '<div class="modalbox">'
        + '<div class="mhead"><b>' + (del ? '删除「' : '搬走「') + escText(RC.shortName(name))
        + '」</b>' + (window.ICON ? ICON.btn('close', '关闭（Esc）', 'data-v="no"') : '<button class="ghost small" type="button" data-v="no">关闭</button>') + '</div>'
        + '<div class="mbody rtdel">'
        + '<p class="rtdelsum"><b>' + st.n + '</b> 本漫画'
        + (st.off ? '<em>（' + st.off + ' 本离线，还没上传）</em>' : '')
        + (del ? '。点一个分类，书就搬过去，这个分类随即删掉。'
               : '。点一个分类，整类搬过去，这个分类留着。') + '</p>'
        + '<div class="rtgrid">' + tiles + '</div>'
        + '<div class="rtnewbox" hidden><input id="rtNewCat" type="text" autocomplete="off"'
        + ' spellcheck="false" placeholder="新分类名，例如 少年漫">'
        + '<button class="primary small" type="button" id="rtNewGo">建好并搬过去</button></div>'
        + (del ? '<button class="rtpurge" type="button" data-purge="1">' + ic('trash', 16)
          + '<span><b>连书一起删</b><i>整个分类进系统回收站，能还原</i></span></button>' : '')
        + '</div></div>';
      document.body.appendChild(wrap);

      var box = wrap.querySelector('.rtnewbox');
      var inp = wrap.querySelector('#rtNewCat');
      var closed = false;
      var escPop = null;
      function close(v) {
        if (closed) return;
        closed = true;
        if (escPop) { escPop(); escPop = null; }
        MHMOTION.leave(wrap);
        resolve(v);
      }
      if (inp) {
        inp.addEventListener('keydown', function (e) {
          if (e.isComposing) return;
          if (e.key === 'Enter') {
            e.stopPropagation();
            wrap.querySelector('#rtNewGo').click();
          }
        });
      }
      wrap.querySelectorAll('[data-v="no"]').forEach(function (b) {
        b.onclick = function () { close(null); };
      });
      wrap.onclick = function (ev) { if (ev.target === wrap) close(null); };
      wrap.querySelectorAll('[data-to]').forEach(function (b) {
        b.onclick = function () { close({ to: b.dataset.to }); };
      });
      wrap.querySelector('[data-new]').onclick = function () {
        box.hidden = false;
        inp.focus();
      };
      wrap.querySelector('#rtNewGo').onclick = function () {
        var v = (inp.value || '').trim();
        if (!v) { inp.focus(); return; }
        close({ to: v });
      };
      var pg = wrap.querySelector('[data-purge]');
      if (pg) pg.onclick = function () { close({ purge: true }); };
      escPop = window.MHESC ? window.MHESC.push(function () { close(null); }, { modal: true }) : null;
    });
  }

  /** 真发请求。needConfirm 是兜底：书单没数到但盘上有东西（比如一堆散图）。 */
  async function rtDeleteSendNow(name, body) {
    var r = null;
    try { r = await post('/api/library/category/delete', body); }
    catch (e) { try { RC.render(); } catch (e2) { } return toast('删除失败：' + ((e && e.message) || e), 6000); }
    if (r && r.needConfirm) {
      var ok2 = await appConfirm('「' + RC.shortName(name) + '」里还有 ' + r.count
        + ' 项（书单里没数到，可能是散图或别的文件）。<br>连它们一起丢进系统回收站？');
      if (!ok2) { try { RC.render(); } catch (e2) { } return; }
      try { r = await post('/api/library/category/delete', { name: name, withBooks: true }); }
      catch (e) { try { RC.render(); } catch (e2) { } return toast('删除失败：' + ((e && e.message) || e), 6000); }
    }
    if (!r || r.ok === false) {
      try { RC.render(); } catch (e2) { }
      return toast((r && r.error) || '删不掉', 7000);
    }

    var fixed = rtRemapSets(r.pairs || []);
    var seg = [];
    if (r.moved) seg.push('搬走 ' + r.moved + ' 项');
    if (fixed) seg.push(fixed + ' 套合集跟着重绑');
    toast((r.alreadyGone
      ? ('分类「' + RC.shortName(name) + '」在本地已不存在，已从列表移除')
      : r.kept
        ? ('已把「' + RC.shortName(name) + '」的书搬到「' + (r.to || '库根') + '」，分类留着')
        : ('已删除分类「' + RC.shortName(name) + '」'))
      + (seg.length ? '（' + seg.join('，') + '）' : ''), 6000);
    afterCatChange(name, r.kept ? name : '');
  }

  function hideCatChip(name) {
    if (!RC.listEl || !RC.listEl.querySelectorAll) return;
    Array.prototype.forEach.call(RC.listEl.querySelectorAll('.rtchip[data-cat]'), function (b) {
      if (decodeURIComponent(b.dataset.cat || '') === name && b.parentNode) b.parentNode.removeChild(b);
    });
  }

  /** 删除分类：界面先移除，倒计时结束才真发请求；撤回则恢复标签。 */
  function rtDeleteSend(name, body) {
    if (body && !body.keep && !body.withBooks
        && window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
      hideCatChip(name);
      window.MHUNDO.defer({
        msg: '已删除分类「' + RC.shortName(name) + '」',
        run: function () { return rtDeleteSendNow(name, body); },
        cancel: function () { try { RC.render(); } catch (e) { } }
      });
      return Promise.resolve();
    }
    return rtDeleteSendNow(name, body);
  }

  /** 书被搬走之后，合集里存的 key 还指着旧路径 —— 不重绑的话那几卷会从合集里消失。
   *  key 的口径和 SETVIEW.keyOf 一致：`f:` 目录 / `p:` 归档，后面是归一化路径。 */
  function rtRemapSets(pairs) {
    if (typeof LIBSET === 'undefined' || !LIBSET.all) return 0;
    var map = {};
    pairs.forEach(function (pr) {
      var o = String(pr[0] || ''), n = String(pr[1] || '');
      if (!o || !n) return;
      var no = LIBPURE.normPath(o), nn = LIBPURE.normPath(n);
      map['f:' + no] = 'f:' + nn;
      map['p:' + no] = 'p:' + nn;
    });
    if (!Object.keys(map).length) return 0;
    var touched = 0;
    LIBSET.all().forEach(function (s) {
      var old = s.keys || [];
      var next = old.map(function (k) { return map[k] || k; });
      var changed = next.some(function (k, i) { return k !== old[i]; });
      if (changed && LIBSET.setKeys(s.id, next)) touched++;
    });
    return touched;
  }

  async function rtRename(name) {
    var to = await RC.rtAskText({
      title: '重命名分类', label: '新名字', value: name,
      placeholder: '例如 少年漫', ok: '改名'
    });
    if (!to || to === name) return;
    var r = null;
    try { r = await post('/api/library/category/rename', { name: name, to: to }); }
    catch (e) { return toast('改名失败：' + ((e && e.message) || e), 6000); }
    if (!r || r.ok === false) return toast((r && r.error) || '改不动', 7000);
    toast('已改名为「' + to + '」', 5000);
    afterCatChange(name, to);
  }

 /*：这两个原来是自己写的（escText 不转引号、escAttr 不转单引号），
     和 core.js 的 esc() 不是同一套。分类名来自磁盘目录，可能就带 ' 或 "，
     转义不全等于把属性拼坏。现在整段删掉，调用点落到 lib-dom.js 的别名上。 */
  return { libRootPath: libRootPath, rtCtxMenu: rtCtxMenu, rtDragMove: rtDragMove,
           rtDropOnBin: rtDropOnBin, showDragHint: showDragHint };
};
