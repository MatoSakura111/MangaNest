'use strict';

/* ---------------- 右键菜单显示哪些动作 ----------------
   「我的设想是可以自定义右键出现的功能，其入口放在设置里面」。

   口径：
     · 存的是**隐藏名单**（config.ctxHidden = ['copyPath', …]），不是"显示名单" ——
       以后新增的动作默认就会出现，不会因为老配置里没写它而被静默藏掉；
     · 「阅读」不受开关影响：它是右键这张菜单的主入口，全勾掉等于右键没什么可点的；
     · 读一次就缓存。右键是高频动作，不能在按下那一刻还去等 /api/config；
       读不到就按"全部显示"走（等于没配过），不猜一个空菜单出来。
   设置页在 ui-settings.js 的「漫画 · 右键菜单」里，读写的就是这个键。 */
var CTXMENU = (function () {
  var hidden = [], loaded = false;

  function ids() {
    return ACTIONS.filter(function (a) { return a.ctx; }).map(function (a) { return a.id; });
  }
  /** 只留认识的 id、去掉「阅读」、去重 —— 配置被手改脏了也不让菜单错乱。 */
  function clean(list) {
    var all = ids(), out = [];
    (list || []).forEach(function (id) {
      id = String(id || '');
      if (id && id !== 'reader' && all.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
    });
    return out;
  }
  function hiddenList() { return hidden; }
  function load() {
    if (loaded) return Promise.resolve(hidden);
    loaded = true;
    return (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (d) {
      hidden = clean(((d && d.config) || {}).ctxHidden);
      return hidden;
    }).catch(function () { return hidden; });
  }
  function save(list) {
    hidden = clean(list);
    return post('/api/config', { ctxHidden: hidden });
  }
  load();
  return { ids: ids, hiddenList: hiddenList, clean: clean, load: load, save: save };
})();

/** 「详情 / 属性」卡片。
 *
 *  为什么要有它：这些事实以前散在三处 —— 悬停层（张数 / 哪个库）、状态栏（路径）、
 *  阅读页（链接）。排查「这本到底传完没、文件在哪、算哪一套」时，没有一个地方能一次看全。
 *  ⚠ 只读：一个字段都不改。缺的字段就不显示那一行（说不知道，不编值）。 */
function libShowInfo(b) {
  if (!b) return;
  var m = libMeta(b);
  var rows = [];
  function row(k, v) {
    if (v === '' || v === null || v === undefined) return;
    rows.push('<dt>' + escText(k) + '</dt><dd>' + escText(v) + '</dd>');
  }
  row('书名', m.title || '（未命名）');
  row('分类', m.category || '（未分类）');
  row('形态', m.isArchive
    ? ((m.archExt || m.archKind || '归档').toUpperCase()
      + (m.archImages ? (' · ' + m.archImages + ' 页') : ''))
    : ('图片目录 · ' + (Number(m.images) || 0) + ' 张'));
  row('本地文件', m.localGone ? ('不在了：' + (m.path || m.folder)) : (m.path || m.folder));
  if (b.bytes) row('体积', fmtBytes(b.bytes));
  /* 同名的其它形态（图集 + 同名压缩包会被并成一格，卡片只显示代表条目）。
      盯着「趣味：ネットショッピング」那张卡问"怎么没显示压缩包" ——
     盘上确实还有一个同名 .rar，但卡片按"图集优先"只报图集，那个包在界面上只有一枚
     小小的「+1」。这里把每一种形态的**格式 / 页数 / 体积 / 传没传**摆出来，
     看一眼就知道那个包在哪、多大、传过没有。
 （「可以」）：每种形态后面给一颗「用这一形态读」——
     同名合并只让代表条目能点，另一个形态在界面上等于被藏了，得给条明路。 */
  var dupes = (typeof LIBMERGE !== 'undefined' && LIBMERGE.others) ? (LIBMERGE.others(b) || []) : [];
  dupes.forEach(function (d, i) {
    var dm = libMeta(d);
    var bits = [dm.isArchive
      ? ((dm.archExt || dm.archKind || '归档').toUpperCase()
        + (dm.archImages ? (' · ' + dm.archImages + ' 页') : ''))
      : ('图片目录 · ' + (Number(dm.images) || 0) + ' 张')];
    bits.push(d.bytes ? fmtBytes(d.bytes) : '体积不知道');
    bits.push(dm.localGone ? '本地已不在' : (dm.diskOnly ? '未上传'
      : ((Number(dm.uploaded) || 0) + ' 张已传')));
    rows.push('<dt>' + (i ? '' : '同名的还有') + '</dt><dd>' + escText(bits.join(' · '))
      + ' <button class="ghost small infobtn" type="button" data-open-dupe="' + i + '">'
      + '用这一形态读</button></dd>');
  });
  var up = Number(m.uploaded) || 0;
  var tot = Number(b.uploadedTotal != null ? b.uploadedTotal : m.images) || 0;
  row('上传进度', m.diskOnly ? '一张都没传过'
    : (up + ' / ' + tot + ' 张' + (m.full ? ' · 已传完' : ' · 还差 ' + Math.max(0, tot - up) + ' 张')));
  if (m.store) row('在哪个库', m.store);
  if (m.url) row('阅读页', m.url);
  if (m.pages) row('阅读页张数', String(m.pages));
  if (b.date) row('时间', String(b.date));
  if (typeof LIBSET !== 'undefined' && typeof SETVIEW !== 'undefined') {
    var k = SETVIEW.keyOf(b);
    var sets = k ? LIBSET.ofKey(k) : [];
    row('所属合集', sets.length
      ? sets.map(function (s) { return s.name + '（' + s.keys.length + ' 卷）'; }).join('、')
      : '不属于任何合集');
  }
  row('标识', String(b.id || ''));

  var wrap = document.createElement('div');
  wrap.className = 'modal infobox';
  wrap.innerHTML = '<div class="modalbox">'
    + '<div class="mhead"><b>详情 / 属性</b></div>'
    + '<div class="mbody"><dl class="infolist">' + rows.join('') + '</dl></div>'
    + '<div class="mfoot">'
    + '<button class="ghost" type="button" data-a="copy">复制路径</button>'
    + '<button class="ghost" type="button" data-a="reveal">打开本地文件</button>'
    + '<button class="ghost" type="button" data-a="meta">编辑元数据</button>'
    + '<button class="ghost" type="button" data-a="ok">关闭</button></div></div>';
  var done = false;
  var escPop = null;
  function close() {
    if (done) return;
    done = true;
    if (escPop) { escPop(); escPop = null; }
    MHMOTION.leave(wrap, function () {
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    });
  }
  /* 打开本地文件：和右键走**同一个动作**（不在这里另写一份 explorer 调用）。 */
  wrap.querySelector('[data-a="reveal"]').onclick = function () {
    runAction('reveal', b);
    close();
  };
  /* 元数据交给 lib-meta.js：这一段有 90 行，塞在这里会把本文件顶过 2000 行。 */
  if (typeof LIBMETA !== 'undefined') LIBMETA.attach(wrap, m.path || '', close);
  wrap.querySelector('[data-a="ok"]').onclick = close;
  wrap.querySelector('[data-a="copy"]').onclick = async function () {
    var b = this;
    var ok = await copyText(m.path || m.folder || '');
    if (ok && window.ANIM && ANIM.copyFeedback) { ANIM.copyFeedback(b, true); }
    else { toast(ok ? '已复制路径' : '复制失败'); }
  };
  /* 「用这一形态读」：关掉卡片，直接按那个形态的 id 进阅读器。
     后端 /api/reader/book 是按 id 在**整份书库**里找的，同名被合并藏起来的那份也在里面，
     所以不用先取消合并。hint 传它自己的 libMeta —— 阅读器靠它判断要不要挂远程加载层。 */
  wrap.querySelectorAll('[data-open-dupe]').forEach(function (btn) {
    btn.onclick = function (ev) {
      ev.stopPropagation();
      var d = dupes[Number(btn.getAttribute('data-open-dupe'))];
      close();
      if (!d) return;
      if (typeof readerOpen !== 'function') return toast('阅读器没加载出来，刷新一下试试');
      readerOpen(d.id, libMeta(d));
    };
  });
  wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
  escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
  document.body.appendChild(wrap);
}

/** 某本书可用的动作（已按显示条件过滤、带上 disabled）。
 *：右键这一路还要过一层**用户自己的开关**（config.ctxHidden）。 */
function actionsFor(b, opts) {
  opts = opts || {};
  var m = libMeta(b);
  var hidden = opts.context ? CTXMENU.hiddenList() : null;
  return ACTIONS.filter(function (a) {
    if (opts.context && !a.ctx) return false;
    if (hidden && a.id !== 'reader' && hidden.indexOf(a.id) >= 0) return false;
    if (opts.panel && !a.panel) return false;
    if (a.desktopOnly && typeof isAndroid === 'function' && isAndroid()) return false;
    if (a.showIf && !a.showIf(m, b)) return false;
    return true;
  }).map(function (a) {
    return {
      id: a.id, label: a.label, big: a.big || a.label, icon: a.icon || '', danger: !!a.danger,
      disabled: a.off ? !!a.off(m, b) : false,
      title: a.title ? a.title(m, b) : ''
    };
  });
}

/** 执行单本动作。所有入口（右键/卡片按钮/浮层）都调它。 */
function runAction(id, book) {
  var a = ACTION_BY_ID[id];
  if (!a) { DIAG.add('未知动作 ' + id); return; }
  if (!book) { DIAG.add('动作 ' + id + ' 没有书对象'); return; }
  var m = libMeta(book);
  if (a.off && a.off(m, book)) return;
  try { return a.run(book, m); }
  catch (e) { toast('操作失败：' + ((e && e.message) || e), 4500); }
}

/* ---------------- 合集的「哪一卷」链接 ----------------
 * 「合集统一上传后 telegraph 链接只有各自的第一集…点击对应
 * 查看按钮应该是选择哪个链接而不是直接跳转」。原因是**卡片的 id 就是第一卷的
 * id**，动作层 byId 拿到的永远是第一卷 —— 于是"复制链接 / 打开阅读页"只会打到
 * 第 1 话，后面几话的页面他一个都拿不到。
 *
 * 这里不缓存成员：合集顺序、成员增删都在 config 的 libSets 里，每次按 key 现算，
 * 和 SETVIEW.expandBooks 同一口径（那套是批量删除/下载在用的，已经被验证过）。
 */
/** 合集 key → 库里那本书；找不到回 null（盘上没了 / 残留条目）。 */
function bookOfSetKey(k) {
  var arr = (typeof LIB !== 'undefined' && LIB.books) || [];
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && SETVIEW.keyOf(arr[i]) === k) return arr[i];
  }
  return null;
}

function setMembersOf(b) {
  if (typeof SETVIEW === 'undefined' || typeof LIBSET === 'undefined') return null;
  var bk = SETVIEW.keyOf(b);
  var set = bk ? LIBSET.firstOfKey(bk) : null;
  if (!set || (set.keys || []).length < 2) return null;
  var out = [];
  (set.keys || []).forEach(function (k) {
    var x = bookOfSetKey(k);
    if (x) out.push(x);
  });
  return out.length > 1 ? out : null;
}

/** 这本书（或它所在的合集）有没有**任何**一条阅读页链接。
 *  「打开阅读页 / 复制链接」两个动作的 off 都问这一句 —— 别各写一份。 */
function anyLinkOf(m, b) {
  if (m && m.url) return true;
  var mem = setMembersOf(b);
  return !!(mem && mem.some(function (x) { return libMeta(x).url; }));
}

/** 合集成员选择器：勾选要从这一套里移出哪几卷。
 *
 *  「这个移出合集的功能能不能自选啊？就像选择复制链接那样，
 *  不然有屁用」。以前合集卡右键「把这一本移出合集…」拿到的永远是**第 1 卷**
 *  （卡片的 id 就是第一卷的 id），别的卷根本选不到。
 *
 *  @param {object} set     LIBSET 里的那条合集
 *  @returns {Promise<string[]|null>}  选中的 key 数组；取消 / Esc / 点外面回 null
 */
function pickSetMembers(set) {
  var keys = (set && set.keys) || [];
  return new Promise(function (resolve) {
    var rows = keys.map(function (k, i) {
      var b = bookOfSetKey(k);
      var m = b ? libMeta(b) : null;
      /* 盘上找不到这一卷也照样列出来 —— 那种"残留 key"正是最该被清掉的。
         名字从 key 尾巴上取（`p:<路径>` / `f:<路径>`）。 */
      var name = m ? m.title : (k.split(/[\\/]/).pop() || k);
      var sub = m
        ? ((Number(m.pages) ? (m.pages + ' 页') : (Number(m.images) ? (m.images + ' 张') : ''))
          + (m.localGone ? ' · 本地已不在' : ''))
        : '本地找不到这一卷（残留条目）';
      return '<label class="linkrow setrow" data-k="' + escAttr(k) + '">'
        + '<input type="checkbox" data-pick="' + i + '">'
        + '<span class="lrtext"><b>' + escText(name) + '</b>'
        + '<em>' + escText(sub || '没有页面信息') + '</em></span></label>';
    }).join('');
    var wrap = document.createElement('div');
    wrap.className = 'modal setpick';
    wrap.innerHTML = '<div class="modalbox">'
      + '<div class="mhead"><b>从《' + escText(set.name) + '》里移出哪几卷？</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody"><div class="linkpick">' + rows + '</div>'
      + '<p class="hint" data-note>只删分组，书本身、上传记录、阅读页都不动。</p>'
      + '<div class="linkfoot"><button class="primary" type="button" data-ok disabled>'
      + '移出选中的 0 卷</button></div>'
      + '</div></div>';
    document.body.appendChild(wrap);

    var closed = false;
    var boxes = Array.prototype.slice.call(wrap.querySelectorAll('input[data-pick]'));
    var okBtn = wrap.querySelector('[data-ok]');
    var note = wrap.querySelector('[data-note]');

    function chosen() {
      return boxes.filter(function (x) { return x.checked; })
        .map(function (x) { return keys[Number(x.getAttribute('data-pick'))]; });
    }
    function sync() {
      var n = chosen().length;
      okBtn.disabled = !n;
      okBtn.textContent = n ? ('移出选中的 ' + n + ' 卷') : '移出选中的 0 卷';
      var left = keys.length - n;
      if (!n) {
        note.textContent = '只删分组，书本身、上传记录、阅读页都不动。';
      } else if (left >= 2) {
        note.textContent = '移出后这套还剩 ' + left + ' 卷。';
      } else if (left === 1) {
        note.textContent = '移出后只剩 1 卷 —— 不足两卷的合集会自动解散（书一本都不动）。';
      } else {
        note.textContent = '全部卷都勾上了 —— 这套会直接解散（书一本都不动）。';
      }
    }
    var escPop = null;
    function done(v) {
      if (closed) return;
      closed = true;
      if (escPop) { escPop(); escPop = null; }
      MHMOTION.leave(wrap);
      resolve(v);
    }
    escPop = window.MHESC ? window.MHESC.push(function () { done(null); }, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = function () { done(null); };
    wrap.onclick = function (ev) { if (ev.target === wrap) done(null); };
    boxes.forEach(function (x) { x.onchange = sync; });
    okBtn.onclick = function () {
      var ks = chosen();
      if (ks.length) done(ks);
    };
    sync();
  });
}

/** 合集的链接面板：一条一卷，各带「打开 / 复制」。
 *
 *  @param {Array} members  合集成员（书对象）
 *  @param {string} mode    'open' | 'copy' —— 只决定底下那句提示怎么说
 *  @returns {Promise<{url:string, act:string, meta:object}|null>}
 *           取消 / Esc / 点外面都回 null（和 RUNSTORE.pick 一个口径）。
 */
function pickSetLink(members, mode) {
  return new Promise(function (resolve) {
    var rows = (members || []).map(function (b, i) {
      var m = libMeta(b);
      var url = m.url || '';
      return '<div class="linkrow' + (url ? '' : ' off') + '">'
        + '<div class="lrtext"><b>' + escText(m.title) + '</b>'
        + '<em>' + escText(url || '（这一卷还没有阅读页）') + '</em></div>'
        + (url
          ? '<button type="button" class="ghost small" data-o="' + i + '">打开</button>'
            + '<button type="button" class="ghost small" data-c="' + i + '">复制</button>'
          : '')
        + '</div>';
    }).join('');
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modalbox" style="width:min(600px,94vw)">'
      + '<div class="mhead"><b>这套有 ' + members.length + ' 个链接</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody"><div class="linkpick">' + rows + '</div>'
      + '<p class="hint">每卷各有一个 telegra.ph 页面 —— 选哪一卷，'
      + (mode === 'copy' ? '复制的就是哪一卷的链接' : '打开的就是哪一卷') + '。</p>'
      + '</div></div>';
    document.body.appendChild(wrap);

    var closed = false;
    var escPop = null;
    function done(v) {
      if (closed) return;
      closed = true;
      if (escPop) { escPop(); escPop = null; }
      MHMOTION.leave(wrap);
      resolve(v);
    }
    escPop = window.MHESC ? window.MHESC.push(function () { done(null); }, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = function () { done(null); };
    wrap.onclick = function (ev) { if (ev.target === wrap) done(null); };

    function take(i, act) {
      var b = members[i];
      var m = libMeta(b);
      done({ url: m.url, act: act, meta: m });
    }
    wrap.querySelectorAll('[data-o]').forEach(function (x) {
      x.onclick = function () { take(Number(x.getAttribute('data-o')), 'open'); };
    });
    wrap.querySelectorAll('[data-c]').forEach(function (x) {
      x.onclick = function () { take(Number(x.getAttribute('data-c')), 'copy'); };
    });
  });
}

/** 合集卡在悬停层里那一行字：不摆"某一卷的链接"当全集的链接。 */
function setLinkLine(b) {
  var mem = setMembersOf(b);
  if (!mem) return '';
  var n = 0;
  mem.forEach(function (x) { if (libMeta(x).url) n++; });
  return n ? ('合集 · ' + n + ' 个链接（每卷一页）') : '合集 · 还没有阅读页';
}

/* ---------------- 「下载 ▾」菜单（.18） ----------------
   以前这里是三个控件并排：一个「下载到本地」按钮、一个格式 <select>、一个
   「每本一个包」勾选框。 问「不是先勾选再点击下载就行了吗，
   还有什么花招」—— 花招只有一个：得说明下载成什么。那就让按钮自己带菜单，
   一次选完，界面上少两个控件。 */
function libDlMenu(anchorEl, onPick) {
  var old = document.getElementById('libDlMenu');
  if (old) { old.parentNode.removeChild(old); return; }   // 再点一次 = 收起
  var m = document.createElement('div');
  m.id = 'libDlMenu';
  m.className = 'ctxmenu show';
  m.innerHTML =
    '<button data-f="folder">取回图集目录</button>'
    + '<button data-f="zip">打包成 zip</button>'
    /* PDF 的 perBook 由 lib-download.js 统一给（每本一个，后端只支持这个） */
    + '<button data-f="pdf">导出 PDF</button>';
  document.body.appendChild(m);
  var el = anchorEl || document.querySelector('[data-libop="batchDownload"]');
  var r = el ? el.getBoundingClientRect() : { left: 40, top: 400 };
  m.style.left = Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.max(8, r.top - m.offsetHeight - 8) + 'px';
  m.querySelectorAll('button').forEach(function (b) {
    b.onclick = function () {
      if (m.parentNode) m.parentNode.removeChild(m);
      onPick(b.dataset.f);
    };
  });
  setTimeout(function () {
    document.addEventListener('mousedown', function h(e) {
      if (!m.contains(e.target)) { if (m.parentNode) m.parentNode.removeChild(m); }
      document.removeEventListener('mousedown', h);
    }, { once: true });
  }, 0);
}

/* ---------------- 批量条「⋯」：统一侧边栏（.18） ----------------
   低频 + 危险的两个动作（认领上传记录 / 删除记录）从这里进右侧抽屉，
   用的是与队列 / 合集 / 自检同一套 PANEL —— 
   「确定更多的那个选项能用到统一的侧边栏」。 */
/** 书库/动画库「⋯」抽屉共用：每行列数选择（自动滞回 或 固定 5~8 列）。 */
function libPickThumbCols() {
  if (typeof appChoose !== 'function') return;
  var cur = (typeof PREF !== 'undefined' && PREF.thumbCols) ? Number(PREF.thumbCols) : 0;
  var opts = [
    { label: '自动', value: '0' },
    { label: '每行 5 个', value: '5' },
    { label: '每行 6 个', value: '6' },
    { label: '每行 7 个', value: '7' },
    { label: '每行 8 个', value: '8' }
  ].map(function (o) {
    o.primary = (cur === Number(o.value));
    return o;
  });
  appChoose('每行列数', '自动模式下小幅拖动窗口列数不变、整行铺满；手动指定后固定列数。',
    opts).then(function (v) {
      if (v === 'cancel' || v == null) return;
      if (typeof PREF !== 'undefined' && PREF.setThumbCols) PREF.setThumbCols(Number(v));
    });
}

function openLibMore() {
  if (typeof PANEL === 'undefined') return;
  var n = SEL.size;
 /* .6：多一个「恢复已移除的书」——「删除」对离线书只是加进忽略名单
     （盘上文件不动，见 lib-state.js 的 MHIDDEN），没有后悔药是不行的。
     没藏过任何书时这一项不出现，别让人去找一个永远是 0 的入口。 */
  /* 旧版这里读 MHIDDEN.count() 给「回收站（N）」；入口搬到左栏后由 RECYCLE.syncBadge 负责 */
  var ic = function (name) { return (window.ICON ? ICON.svg(name, 17) : ''); };
  PANEL.open('libmore', {
    title: '更多',
    badge: n ? ('已选 ' + n + ' 部') : '还没选书',
 /* .5：排版重做（「还有个丑到爆的更多选项排版」）。
       以前是一串 .spitem 紧贴着往下排，标题和说明挤成一片、彼此也没边界；
       现在按**用途分组**（入库 / 上传 / 清理），每项是带箭头的卡片。

 两条口径：
         · 「管理来源和对齐目录位置对调」—— 对齐目录是要动手做的事，排前面；
         · 「这几个选项的副标题选择悬浮后光标右下角显示」—— 说明常驻会把这一屏
           挤成大段文字，改成卡片只留标题、悬浮才出浮签（见 web/ui-tip.js）。 */
    html: '<div class="anmlist">'
      + '<div class="anmgt">入库</div>'
      + '<button class="anmrow" data-a="addsrc" type="button" title="选一个文件夹或 zip/pdf 登记进漫画">'
      + '<span class="anmicobox">' + ic('plus') + '</span><b>添加本地漫画</b><span class="anmarr">›</span></button>'
      + '<button class="anmrow" data-a="recat" type="button" title="' + (n ? ('把选中的 ' + n + ' 本放进另一个分类') : '勾书后放进另一个分类') + '">'
      + '<span class="anmicobox">' + ic('folder') + '</span><b>更改分类</b><span class="anmarr">›</span></button>'
      + '<button class="anmrow" data-a="align" type="button" title="目录搬过 / 改过名后，把上传记录对回新位置">'
      + '<span class="anmicobox">' + ic('link') + '</span><b>对齐目录</b><span class="anmarr">›</span></button>'
      + '<div class="anmgt" style="margin-top:14px">上传</div>'
      + '<button class="anmrow" data-a="retry" type="button" title="上次没传完、或传失败的重新传一遍">'
      + '<span class="anmicobox">' + ic('upload') + '</span><b>重新传送失败文件</b><span class="anmarr">›</span></button>'
      + '<button class="anmrow" data-a="queue" type="button" title="选择漫画加入队列">'
      + '<span class="anmicobox">' + ic('queue') + '</span><b>选择漫画加入队列</b><span class="anmarr">›</span></button>'
      + '<button class="anmrow" data-a="movestore" type="button" title="' + (n ? ('把选中的 ' + n + ' 本转移到另一个云端仓库') : '选择漫画转移仓库') + '">'
      + '<span class="anmicobox">' + ic('move') + '</span><b>选择漫画转移仓库</b><span class="anmarr">›</span></button>'
      + '<div class="anmgt" style="margin-top:14px">显示</div>'
      + '<button class="anmrow" data-a="thumbcols" type="button" title="设置网格视图每行显示的数量">'
      + '<span class="anmicobox">' + ic('folder') + '</span><b>每行列数</b><span class="anmarr">›</span></button>'
      + '</div>',
 /* .3：原来这里还有一组「清理 → 回收站（N）」。回收站已经**置顶到左栏最上面**了
       （「置顶在侧边栏的上面，换位置懂吗」），抽屉里不再留第二条入口 ——
       同一个功能两个入口，用户只会问"到底点哪个"。 */
    onMount: function (host) {
      host.querySelectorAll('[data-a]').forEach(function (b) {
        b.onclick = function () {
          var a = b.dataset.a;
          PANEL.close();                 // 先收抽屉，别挡着确认框
          if (a === 'addsrc') return libAddSource();
          if (a === 'recat') return BATCH.batchRecat(b);
          /* 按钮还留在 DOM 里（hidden），转调它自己 —— alignLib 是 lib-controller.js
             的局部函数，跨文件拿不到，但 onclick 已经绑好了。 */
          if (a === 'align') {
            var ab = document.getElementById('alignLib');
            return ab ? ab.click() : toast('对齐入口没加载出来');
          }
          if (a === 'queue') return BATCH.batchQueue();
          if (a === 'movestore') return BATCH.batchMoveStore();
          if (a === 'thumbcols') return libPickThumbCols();
          if (a === 'retry') {
            return (typeof retryMissing === 'function') ? retryMissing()
              : toast('这条只在桌面程序里可用');
          }
        };
      });
    }
  });
}


/* ---------------- 书源：登记 / 管理（登记式书源） ----------------
 * 产品口径变了：以前"拖进窗口"= 把书**复制**进漫画库，于是必须先设漫画根目录；
 * 现在是在任意位置的书上登记一条来源，直接进库，文件留在原地。
 * 这两项都只在桌面程序里成立（要系统选择框、要宿主接口），浏览器预览里明说。 */
/*：空书库里那颗「或者选一个文件夹…」。
   用 document 上的委托，和 `[data-cloud-empty]` 同一个套路 ——
   空状态是 innerHTML 重画的，绑在按钮上每次都要重接，委托则一次就够。 */
document.addEventListener('click', function (e) {
  var el = e.target && e.target.closest ? e.target.closest('[data-lib-drop]') : null;
  if (!el) return;
  e.preventDefault();
  libAddSource();
});

async function libAddSource() {
  var bridge = (window.manganest && window.manganest.api) ? window.manganest.api : null;
  if (!bridge || typeof bridge.mh_source_add !== 'function') {
    return toast('仅桌面程序可用', 4000);
  }
  /* 第二个参数 = 也列归档文件：这里是「添加本地漫画」，要能直接选一个 zip/pdf，
     只列文件夹的话用户根本看不见它们。 */
  var p = await callDep('pickFolder', '', true);
  if (!p) return;                        // 用户取消（pickFolder 取消返回 ''）
  try {
    var r = await bridge.mh_source_add([p]);
    if (!r || r.ok === false) {
      // 后端可能给数组 errors（每个路径一条原因），取第一条就够说清
      var why = (r && r.errors && r.errors[0]) || (r && r.error) || '未知原因';
      return toast('登记失败：' + why, 6000);
    }
    /* 登记 = 用户要把这本书放进来。之前「从库里移除」过的同名路径还挂在
       hiddenBooks 里，不放出来的话书架上就是"登记成功但一本没有"。 */
    if (typeof MHIDDEN !== 'undefined' && MHIDDEN.forget) {
      try { await MHIDDEN.forget([p]); } catch (e) { }
    }
    /* 纯网页版：选目录 = 挂载本地目录当漫画源（文件留在原地，浏览器也写不进
       任意本地目录），没有「复制进库 / 选分类」这条路 —— 所以不弹「入库 · 1 项」
       弹层，直接把目录填进底栏并走同一条扫描流程（底栏会显示进度、可停止）。 */
    if (window.MHWEB && window.MHWEB.virtualApi) {
      var fi = $('folder');
      if (fi) fi.value = p;
      if (typeof dockScan === 'function') { await dockScan(); return; }
      loadLibrary(true);
      return;
    }
    /* 接口只回数量、不回 label —— 界面上要给人看"登记了哪个"，就用路径最后一段，
       和用户在选择框里看到的名字一致。 */
    var name = String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
    toast('已登记：' + name + '（' + (Number(r.books) || 0) + ' 本）', 5000);
    loadLibrary(true);
 /* .3：「选中进软件」和「拖进来」走同一个出口 —— 登记完之后问一次
       "要不要复制一份进漫画（选分类）"。以前这里只登记，用户以为没进去。 */
    try { if (typeof mhOfferCopy === 'function') mhOfferCopy([p]); } catch (e) { }
  } catch (e) { toast('登记失败：' + ((e && e.message) || e), 6000); }
}

