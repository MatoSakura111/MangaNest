/** 合集视图子模块：drawer.js（从 lib-set-view.js 拆分）：右侧抽屉内容渲染、刷新与小对话框。 */
window.MHSETVIEW_DRAWER = function (C) {
  'use strict';
  function renderDrawerBody(box, set, r, isDone, opts) {
    if (!box) return;

    box.innerHTML =
      '<div class="sdacts">'
      + '<button class="primary small" data-a="all">全部加入队列</button>'
      + '<button class="ghost small" data-a="rename">改名</button>'
      + '<button class="ghost small" data-a="dissolve">解散</button>'
      + '</div>'
      + '<div class="sdlist"></div>'
      + '<p class="sdhint">拖动行首可调卷序（第一卷就是"从第一卷开始读"的那一卷）。'
      + '每一卷仍然各自上传、各自一个阅读页 —— 合集只是一条分组。</p>';

    var list = box.querySelector('.sdlist');

    if (r.missing.length) {
      var miss = document.createElement('div');
      miss.className = 'sdmissing';
      miss.textContent = '有 ' + r.missing.length + ' 卷不在当前扫描结果里（可能被删/改名/搬走了），'
        + '合集不会自动丢掉它们，下次扫到就回来。';
      list.appendChild(miss);
    }

    r.books.forEach(function (b, i) {
      var ok = isDone(b);
      var row = document.createElement('div');
      row.className = 'sdrow' + (ok ? ' ok' : '');
      row.dataset.key = C.keyOf(b);
      row.innerHTML =
        '<span class="sdgrip" title="拖动调序">⣿</span>'
        + '<span class="sdnum">' + (i + 1) + '</span>'
        + '<div class="sdmain">'
        + '<b title="' + escAttr(b.title || '') + '">' + escText(b.title || '') + '</b>'
        + '<span>' + escText(b.category || '') + ' · ' + Number(b.count || 0) + ' 张</span>'
        + '</div>'
        + '<span class="sdst">' + (ok ? '已上线' : (Number(b.uploaded || 0) ? Math.round(Number(b.uploaded) / Math.max(1, Number(b.count || 1)) * 100) + '%' : '未传')) + '</span>'
        + '<button class="ghost small" data-a="up" title="只上传这一卷">上传</button>'
        + '<button class="ghost small" data-a="dir" title="在资源管理器里打开这一卷">文件夹</button>';
      list.appendChild(row);

      row.querySelector('[data-a="up"]').onclick = async function () {
        if (typeof reupGuard === 'function') {
          var okp = await reupGuard([b.path]);
          if (!okp || !okp.length) return;
        }
        try {
          await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
            paths: [b.path],
          });
          await queueStartRun([b.path]);
          toast('已加入队列：' + (b.title || ''));
        } catch (e) { toast('加入失败：' + e.message, 4000); }
      };
      row.querySelector('[data-a="dir"]').onclick = function () {
        post('/api/reveal', { path: b.path }).then(function (r2) {
          if (!r2 || !r2.ok) toast('打不开：' + ((r2 && r2.error) || '未知原因'), 4000);
        }).catch(function (e) { toast('打不开：' + e.message, 4000); });
      };
    });

    /* 拖动调序：用 SortableJS（web/Sortable.min.js）。
 .19（「源可拖动排序的功能效果这么好，别的可拖动的能不能套用这个」）：
       原来这是手写的 HTML5 DnD —— 没动画、没有落点提示、还得在每个 dragstart 里
       stopPropagation 挡住"拖文件进窗口导入"。换成 Sortable 之后这些全不用管：
       它走指针事件，根本不触发原生 drag 那一套。
       `handle` 限在行首那颗 ⣿ 上，避免"点一行就开始拖"。 */
    if (window.Sortable) {
      window.Sortable.create(list, {
        animation: 150,
        draggable: '.sdrow',
        handle: '.sdgrip',
        ghostClass: 'sddragghost',
        onEnd: function () {
          var ks = Array.prototype.map.call(list.querySelectorAll('.sdrow'),
            function (row) { return row.dataset.key; });
          if (ks.join('|') === set.keys.join('|')) return;
          if (LIBSET.setKeys(set.id, ks)) {
            refreshAll();
            C.openDrawer(set, opts);          /* 顺序变了，重画抽屉（卷号跟着变） */
          }
        }
      });
    } else {
      console.warn('[sets] 没有 Sortable，卷序暂时不能拖');
    }

    /* 关闭按钮在抽屉头部（PANEL 自带），这里不再绑 .sdclose */
    box.querySelector('[data-a="all"]').onclick = async function () {
      var paths = r.books.map(function (b) { return b.path; }).filter(Boolean);
      if (!paths.length) return;
      var allow = (typeof reupGuard === 'function') ? await reupGuard(paths) : paths;
      if (!allow || !allow.length) return;
      try {
        await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
          paths: allow,
        });
        await queueStartRun(allow);
        toast('已加入 ' + allow.length + ' 卷');
      } catch (e) { toast('加入失败：' + e.message, 4000); }
    };
    box.querySelector('[data-a="rename"]').onclick = async function () {
      var n = await textDialog('合集改名', '现在的名字', set.name);
      if (n && LIBSET.rename(set.id, n)) { refreshAll(); C.openDrawer(set, opts); }
    };
    box.querySelector('[data-a="dissolve"]').onclick = async function () {
      if (await appConfirm('解散《' + set.name + '》？\n\n只删这条分组，**不会删任何书**。')) {
        LIBSET.remove(set.id); C.closeDrawer(); refreshAll();
      }
    };
  }

  /** 重画当前页（上传页只重绘书单，不重扫盘） */
  function refreshAll() {
    try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
    try { if (typeof renderLibrary === 'function') renderLibrary(); } catch (e) { }
    try { if (typeof renderLibCats === 'function') renderLibCats(); } catch (e) { }
  }

  /* ============================ 4. 两个小对话框 ============================ */

  /** 单行文本输入框（自建 DOM，复用 .modal；不用原生 prompt —— 项目禁止原生弹窗） */
 /*卷序拖拽（用 SortableJS，MIT）。
     之前是手写的原生 draggable —— 能用，但没动画、边界处理糙、触摸端基本不可用。
     脚本跟着包走（`web/Sortable.min.js`），**不走 CDN**：这软件要能离线跑。
     下面那段原生实现留作兜底（脚本缺失时不至于完全不能拖）。 */
  function bindDragSort(list, onDrop) {
    if (typeof Sortable !== 'undefined') {
      try {
        Sortable.create(list, {
          animation: 140,
          draggable: 'li',
          ghostClass: 'dragging',
          chosenClass: 'setchosen',
          dragClass: 'setdrag',
          onEnd: function () { if (onDrop) onDrop(); }
        });
        return;
      } catch (e) { /* 落到下面的原生实现 */ }
    }
    var dragEl = null;
    list.addEventListener('dragstart', function (e) {
      var li = e.target.closest ? e.target.closest('li') : null;
      if (!li || li.parentNode !== list) return;
      dragEl = li;
      li.classList.add('dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); } catch (x) { }
    });
    list.addEventListener('dragover', function (e) {
      if (!dragEl) return;
      e.preventDefault();
      var over = e.target.closest ? e.target.closest('li') : null;
      if (!over || over === dragEl || over.parentNode !== list) return;
      var r = over.getBoundingClientRect();
      var after = (e.clientY - r.top) > r.height / 2;
      list.insertBefore(dragEl, after ? over.nextSibling : over);
    });
    list.addEventListener('dragend', function () {
      if (dragEl) dragEl.classList.remove('dragging');
      dragEl = null;
      if (onDrop) onDrop();
    });
    list.addEventListener('drop', function (e) { e.preventDefault(); });
  }

  /** 输入框弹窗。`order` 给了就是「带排序的」：返回 `{name, keys}`；否则返回字符串。

      `order = [{key, label}]` —— 卷序原来只按书名里的卷号自动排（第3.5話会跑到
      第1話前面），现在可以拖。「组成合集居然没有自定义顺序，
      就在这个界面干，各个可以拖动的那种来排序」。 */
  function textDialog(title, hint, value, order) {
    return new Promise(function (resolve) {
      var sorted = Array.isArray(order) && order.length > 1;
      var wrap = document.createElement('div');
      wrap.className = 'modal setdlg';
      wrap.innerHTML = '<div class="modalbox" style="width:min(440px,96vw)">'
        + '<div class="mhead"><b></b></div>'
        + '<div class="mbody"><p class="setdlg-hint"></p><input type="text" class="setdlg-in">'
        + (sorted ? '<ul class="setorder"></ul>'
          + '<p class="hint" style="margin:6px 0 0">拖动可以调卷序（从上到下 = 第 1 卷到最后一卷）。</p>'
          : '')
        + '</div>'
        + '<div class="mfoot"><button class="ghost" data-a="no">取消</button>'
        + '<button class="primary" data-a="yes">确定</button></div></div>';
      wrap.querySelector('.mhead b').textContent = title || '输入';
      wrap.querySelector('.setdlg-hint').textContent = hint || '';
      var input = wrap.querySelector('.setdlg-in');
      input.value = value || '';
      if (sorted) {
        var ul = wrap.querySelector('.setorder');
        ul.innerHTML = order.map(function (it) {
          return '<li draggable="true" data-key="'
            + htmlEsc(it.key).replace(/"/g, '&quot;') + '">'
            + '<i>⠿</i><span>' + htmlEsc(it.label || it.key) + '</span></li>';
        }).join('');
        bindDragSort(ul);
      }
      var done = false;
      function close(v) {
        if (done) return; done = true;
        MHMOTION.leave(wrap);
        resolve(v);
      }
      function take() {
        var name = input.value.trim() || null;
        if (!name) return null;
        if (!sorted) return name;
        var keys = Array.prototype.map.call(
          wrap.querySelectorAll('.setorder li'), function (li) { return li.dataset.key; });
        return { name: name, keys: keys };
      }
      wrap.querySelector('[data-a="no"]').onclick = function () { close(null); };
      wrap.querySelector('[data-a="yes"]').onclick = function () { close(take()); };
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); close(take()); }
        if (e.key === 'Escape') { e.preventDefault(); close(null); }
      });
      document.body.appendChild(wrap);
      try { input.focus(); input.select(); } catch (e) { }
    });
  }

  /** 「组成合集」：先给一个按卷号剥好的默认名（用户：去掉卷号的书名，但可改），
   *  并检查这些书是不是已经在别的合集里（允许多套，只提示不阻断）。 */
  async function composeDialog(keys, books) {
    if (!keys || keys.length < 2) { toast('至少选 2 本才能组成合集'); return null; }
    var first = (books && books[0]) || {};
    var guess = LIBSET.stripVolume(first.title || first.name || '') || String(first.title || '') || '合集';
    var warn = LIBSET.conflicts(keys);
    var hint = '这 ' + keys.length + ' 本会收成一套（每卷仍然各自上传、各自一个阅读页）。'
      + (warn.length ? '\n\n注意：其中有书已经在《' + warn.join('》《') + '》里 —— 允许多套，但两套都会显示它。' : '');
    /* 带排序：拖动决定卷序（默认顺序是 sortKeysByTitle 按书名卷号排的） */
    var order = (books || []).map(function (b, i) {
      return { key: keys[i], label: (b && (b.title || b.name)) || keys[i] };
    }).filter(function (x) { return x.key; });
    var r = await textDialog('组成合集（' + keys.length + ' 本）', hint, guess, order);
    if (!r) return null;
    var name = (typeof r === 'string') ? r : r.name;
    var useKeys = (typeof r === 'string') ? keys : (r.keys && r.keys.length ? r.keys : keys);
    var set = LIBSET.create(name, useKeys);
    if (!set) { toast('组成失败：至少要 2 本'); return null; }
    return set;
  }

 /** 把某一本并进**已有**的合集（.10 起上传页右键与漫画库右键共用这一份）。
   *  为什么不做成"就地新建"：一套至少两卷，右键只有一本 —— 新建走批量条的「组成合集」。
   *  @param {string} key   目标书的库标识（SETVIEW.keyOf 的结果）
   *  @param {string} title 书名，只用来当对话框标题 */
  async function addToExisting(key, title) {
    if (typeof LIBSET === 'undefined') return;
    var sets = LIBSET.all();
    if (!sets.length) {
      return toast('还没有任何合集：先勾选两本以上，用底部的「组成合集」新建一套', 6000);
    }
    if (!key) return toast('这本还没拿到库标识，先刷新一次再试', 5000);

    var choices = sets.map(function (s) {
      var already = (s.keys || []).indexOf(key) >= 0;
      return {
        label: (already ? '✓ 已在 ' : '') + s.name + '（' + (s.keys || []).length + ' 卷）',
        value: s.id,
        primary: !already,
      };
    });
    choices.push({ label: '取消', value: 'cancel' });
    var pick = await appChoose('加入合集 · ' + (title || ''),
      '选一套把它并进去（套内卷序会按书名自动重排）。', choices);
    if (!pick || pick === 'cancel') return;

    if (!LIBSET.addMember(pick, key)) { toast('这本已经在这套里了'); return; }

    /* 卷序重排：沿用"按书名自然序"（卷2 排在卷10 前面）。
       书名从两处找：上传页的 books 或漫画的 LIB.books —— 哪边有就用哪边，
       都找不到就退回 key 本身（顺序不完美，但不会丢卷）。 */
    var s2 = LIBSET.byId(pick);
    var pool = [];
    try {
      if (typeof books !== 'undefined' && books && books.length) pool = pool.concat(books);
    } catch (e) { /* 上传页未初始化 */ }
    try {
      if (typeof LIB !== 'undefined' && LIB.books && LIB.books.length) pool = pool.concat(LIB.books);
    } catch (e) { /* 漫画未初始化 */ }
    var byKey = C.bookByKeyMap(pool);

    LIBSET.setKeys(pick, LIBSET.sortKeysByTitle((s2.keys || []).slice(), function (kk) {
      var hit = byKey[kk];
      return (hit && (hit.title || hit.name)) || kk;
    }));
    refreshAll();
    toast('已加入《' + s2.name + '》');
  }
  return { renderDrawerBody: renderDrawerBody, refreshAll: refreshAll, bindDragSort: bindDragSort,
           textDialog: textDialog, composeDialog: composeDialog, addToExisting: addToExisting };
};
